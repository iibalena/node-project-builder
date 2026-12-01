import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, LessThan, Not, Repository } from 'typeorm';
import * as fs from 'fs';
import { createHash } from 'crypto';
import {
  BuildEntity,
  BuildStatus,
  BuildTrigger,
} from '../../../shared/src/db/entities/build.entity';
import { RepoEntity } from '../../../shared/src/db/entities/repo.entity';
import {
  PublicationDistributionType,
  PublicationEntity,
  PublicationPlatform,
  PublicationProvider,
  PublicationStatus,
  ReleaseTask,
  ChangeSummaryEntry,
} from '../../../shared/src/db/entities/publication.entity';
import { VersionCodeStateEntity } from '../../../shared/src/db/entities/version-code-state.entity';
import { PlanPublicationDto } from './dto/plan-publication.dto';
import { CreatePublicationDto } from './dto/create-publication.dto';
import { UpdatePublicationStatusDto } from './dto/update-publication-status.dto';
import { ListPublicationsDto } from './dto/list-publications.dto';
import { ListReleasesDto } from './dto/list-releases.dto';
import { ExecutePublicationDto } from './dto/execute-publication.dto';
import { I18nService } from '../../../shared/src/i18n/i18n.service';
import { GooglePlayPublisherService } from './google-play-publisher.service';
import { GitHubRepoService } from '../repos/github-repo.service';
import { TaskNotificationService } from './task-notification.service';
import { AlertEmailService } from '../../../shared/src/notifications/alert-email.service';
import { parseTasksFromCommits } from '../../../shared/src/releases/pr-tasks';
import { ReleaseNotesAiService } from '../releases/release-notes-ai.service';

@Injectable()
export class PublicationsService {
  private readonly logger = new Logger(PublicationsService.name);

  constructor(
    @InjectRepository(BuildEntity)
    private readonly buildRepository: Repository<BuildEntity>,
    @InjectRepository(RepoEntity)
    private readonly repoRepository: Repository<RepoEntity>,
    @InjectRepository(PublicationEntity)
    private readonly publicationRepository: Repository<PublicationEntity>,
    @InjectRepository(VersionCodeStateEntity)
    private readonly versionCodeStateRepository: Repository<VersionCodeStateEntity>,
    private readonly dataSource: DataSource,
    private readonly i18n: I18nService,
    private readonly googlePlayPublisher: GooglePlayPublisherService,
    private readonly githubRepoService: GitHubRepoService,
    private readonly taskNotification: TaskNotificationService,
    private readonly alertEmail: AlertEmailService,
    private readonly releaseNotesAi: ReleaseNotesAiService,
  ) {}

  private getGooglePlayServiceAccountPath() {
    return String(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON ?? '').trim();
  }

  private normalizeTrack(track?: string) {
    const value = String(track ?? 'internal').trim().toLowerCase();
    return value.length > 0 ? value : 'internal';
  }

  private isMainOrMasterRef(ref?: string | null) {
    const value = String(ref ?? '')
      .trim()
      .toLowerCase()
      .replace('refs/heads/', '');

    return value === 'main' || value === 'master';
  }

  private isPrBuild(build: BuildEntity) {
    return (
      build.trigger === BuildTrigger.PR ||
      (build.prNumber != null && !this.isMainOrMasterRef(build.ref))
    );
  }

  private resolveDistributionForBuild(args: {
    build: BuildEntity;
    requestedTrack?: string;
    productionReady?: boolean;
  }) {
    if (this.isPrBuild(args.build)) {
      // App ja em producao: usa Internal App Sharing (link efemero por build).
      if (args.productionReady) {
        return {
          distributionType: PublicationDistributionType.INTERNAL_APP_SHARING,
          track: null,
        };
      }
      // App ainda fora de producao: publica na faixa de Teste interno (TRACK),
      // que nao exige o app publicado em producao.
      return {
        distributionType: PublicationDistributionType.TRACK,
        track: 'internal',
      };
    }

    return {
      distributionType: PublicationDistributionType.TRACK,
      track: this.normalizeTrack(args.requestedTrack),
    };
  }

  private async getRepoProductionReady(repoId: number): Promise<boolean> {
    const repo = await this.repoRepository.findOne({ where: { id: repoId } });
    return repo?.playProductionReady ?? false;
  }

  private buildInternalTrackComment(args: {
    build: BuildEntity;
    versionCode: number | null;
    optInUrl: string;
  }) {
    const commitShort = String(args.build.commitSha ?? '').slice(0, 7);
    const lines = [
      'Build publicado na faixa de Teste interno do Google Play:',
      '',
      `Branch: ${args.build.ref}`,
      `Commit: ${commitShort}`,
    ];
    if (args.versionCode != null) {
      lines.push(`versionCode: ${args.versionCode}`);
    }
    if (args.optInUrl) {
      lines.push('', `Acesso (testers): ${args.optInUrl}`);
    } else {
      lines.push(
        '',
        'Acesso: abra o app pela sua conta de tester interno (link de opt-in nao configurado no repo).',
      );
    }
    return lines.join('\n');
  }

  private buildPrCommentMessage(args: {
    build: BuildEntity;
    downloadUrl: string;
    expiresAt?: Date | null;
  }) {
    const commitShort = String(args.build.commitSha ?? '').slice(0, 7);
    const expiresText = args.expiresAt
      ? args.expiresAt.toISOString().slice(0, 10)
      : '60 dias';

    return [
      'Build disponivel para testes:',
      '',
      `Branch: ${args.build.ref}`,
      `Commit: ${commitShort}`,
      `Download: ${args.downloadUrl}`,
      '',
      `Observacao: link valido ate ${expiresText}`,
    ].join('\n');
  }

  // O Play rejeita (400) notas acima de 500 caracteres por idioma, e isso ja
  // derrubou releases de producao silenciosamente. Corta em limite de linha
  // para nao publicar um item pela metade.
  private clampReleaseNotes(notes: string | null): string | null {
    const MAX = 500;
    const value = (notes ?? '').trim();
    if (!value || value.length <= MAX) return notes;

    const suffix = '\n(...)';
    const budget = MAX - suffix.length;
    const lines = value.split('\n');
    const kept: string[] = [];
    let used = 0;

    for (const line of lines) {
      const cost = kept.length === 0 ? line.length : line.length + 1;
      if (used + cost > budget) break;
      kept.push(line);
      used += cost;
    }

    if (kept.length === 0) {
      return `${value.slice(0, budget)}${suffix}`;
    }

    return `${kept.join('\n')}${suffix}`;
  }

  private async collectReleaseTasks(args: {
    repo: RepoEntity;
    publicationId: number;
    headSha: string;
    scope?: { track?: string; distributionType?: PublicationDistributionType };
    // Usado quando nao existe publicacao anterior (primeira notificacao do
    // repo): sem isso a primeira release sairia sempre sem tarefa nenhuma.
    fallbackBaselineSha?: string | null;
  }): Promise<{ tasks: ReleaseTask[]; subjects: string[] }> {
    const empty = { tasks: [] as ReleaseTask[], subjects: [] as string[] };

    // Not(id): a publicacao atual ja foi salva como SUCCESS, entao sem isso ela
    // mesma seria encontrada como "anterior".
    const previous = await this.publicationRepository.findOne({
      where: {
        repositoryId: args.repo.id,
        ...(args.scope?.distributionType
          ? { distributionType: args.scope.distributionType }
          : { track: args.scope?.track ?? 'production' }),
        status: PublicationStatus.SUCCESS,
        id: Not(args.publicationId),
      },
      order: { createdAt: 'DESC' },
    });

    const baseline = previous?.commitSha || args.fallbackBaselineSha || null;
    if (!baseline || baseline === args.headSha) {
      return empty;
    }

    const commits = await this.githubRepoService.compareCommits(
      args.repo.owner,
      args.repo.name,
      baseline,
      args.headSha,
    );

    const messages = commits.map((c) => c.message);
    const subjects = messages
      .map((m) => m.split('\n')[0].trim())
      .filter((s) => s && !/^Merge (pull request|branch|remote-tracking)/i.test(s));

    return { tasks: parseTasksFromCommits(messages), subjects };
  }

  // Busca o corpo do PR e a tarefa linkada ("Fixes <url>") para a IA ter o que
  // foi feito e o porque, em vez de so o titulo do PR.
  private async buildChangeSummary(
    repo: RepoEntity,
    tasks: ReleaseTask[],
  ): Promise<ChangeSummaryEntry[] | null> {
    if (!tasks.length) return null;

    // Teto defensivo: release gigante nao vira dezenas de chamadas ao GitHub.
    const selected = tasks.slice(0, 15);

    const items = await Promise.all(
      selected.map(async (task) => {
        let prBody: string | null = null;
        let issueTitle: string | null = null;
        let issueBody: string | null = null;
        let issueLabels: string[] = [];

        try {
          const pr = await this.githubRepoService.getPullRequest(
            repo.owner,
            repo.name,
            task.prNumber,
          );
          prBody = pr.body || null;

          const link = (pr.body ?? '').match(
            /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/i,
          );
          if (link) {
            const issue = await this.githubRepoService.getIssue(
              link[1],
              link[2],
              Number(link[3]),
            );
            if (issue) {
              issueTitle = issue.title;
              issueBody = issue.body;
              issueLabels = issue.labels;
            }
          }
        } catch (err: any) {
          this.logger.warn(
            `Falha ao buscar detalhes do PR #${task.prNumber} (${repo.owner}/${repo.name}): ${err?.message ?? err}`,
          );
        }

        return {
          prNumber: task.prNumber,
          task: task.task,
          title: task.title,
          prBody,
          issueTitle,
          issueBody,
          issueLabels,
        };
      }),
    );

    return this.releaseNotesAi.generateChangeSummary({
      appName: repo.name,
      items,
    });
  }

  // Nunca pode derrubar a publicacao: nesse ponto a release ja foi pro ar.
  private async notifyProductionRelease(args: {
    repo: RepoEntity;
    build: BuildEntity;
    publication: PublicationEntity;
  }) {
    const { repo, build, publication } = args;

    try {
      const ref = build.commitSha ?? repo.defaultBranch;

      const pubspec = await this.githubRepoService.getFileContent(
        repo.owner,
        repo.name,
        'pubspec.yaml',
        ref,
      );
      publication.versionName =
        pubspec?.match(/^version:\s*(\S+)\s*$/m)?.[1] ?? null;

      // android:label e o nome que o usuario ve, diferente do nome do repo.
      const manifest = await this.githubRepoService.getFileContent(
        repo.owner,
        repo.name,
        'android/app/src/main/AndroidManifest.xml',
        ref,
      );
      publication.appName =
        manifest?.match(/android:label="([^"]+)"/)?.[1]?.trim() ?? null;

      publication.tasks = (
        await this.collectReleaseTasks({
          repo,
          publicationId: publication.id,
          headSha: build.commitSha ?? '',
        })
      ).tasks;
      publication.changeSummary = await this.buildChangeSummary(
        repo,
        publication.tasks,
      );

      await this.publicationRepository.save(publication);
    } catch (err: any) {
      this.logger.warn(
        `Falha ao montar dados da release publicationId=${publication.id}: ${err?.message ?? err}`,
      );
    }

    await this.sendReleaseEmail({ repo, build, publication });
  }

  // Resultado gravado na publicacao: sem isso, saber se o e-mail saiu dependia
  // de garimpar log de terminal.
  private async sendReleaseEmail(args: {
    repo: RepoEntity;
    build: BuildEntity;
    publication: PublicationEntity;
    recipientsOverride?: string[];
  }): Promise<{ sent: boolean; reason?: string }> {
    const { repo, build, publication } = args;

    if (!repo.notifyReleases) {
      this.logger.log(
        `Notificacao desativada para ${repo.owner}/${repo.name} (notifyReleases=false) publicationId=${publication.id}`,
      );
      return { sent: false, reason: 'notificacao desativada para este repo' };
    }

    const isBackend =
      publication.distributionType === PublicationDistributionType.ARTIFACT;
    let outcome: { sent: boolean; reason?: string };

    try {
      outcome = await this.alertEmail.sendProductionReleaseEmail({
        appName: publication.appName || repo.name,
        repoFullName: `${repo.owner}/${repo.name}`,
        version: publication.versionName,
        versionCode: publication.versionCode,
        commitSha: build.commitSha ?? '',
        releaseNotes: publication.releaseNotes,
        tasks: publication.tasks ?? [],
        changeSummary: publication.changeSummary ?? [],
        storeUrl:
          !isBackend && repo.androidAppId
            ? `https://play.google.com/store/apps/details?id=${repo.androidAppId}`
            : null,
        kind: isBackend ? 'backend' : 'app',
        artifactPath: isBackend ? publication.downloadUrl : null,
        publishedAt: publication.updatedAt ?? new Date(),
        recipientsOverride: args.recipientsOverride,
      });
    } catch (err: any) {
      outcome = { sent: false, reason: err?.message ?? String(err) };
    }

    if (outcome.sent) {
      this.logger.log(
        `E-mail de release de producao enviado publicationId=${publication.id} repo=${repo.owner}/${repo.name}`,
      );
    } else {
      this.logger.warn(
        `E-mail de release de producao nao enviado publicationId=${publication.id}: ${outcome.reason}`,
      );
    }

    // Um teste com destinatario forcado nao deve sobrescrever o status real.
    if (!args.recipientsOverride) {
      try {
        publication.emailSent = outcome.sent;
        publication.emailError = outcome.sent ? null : (outcome.reason ?? null);
        await this.publicationRepository.save(publication);
      } catch (err: any) {
        this.logger.warn(
          `Falha ao gravar status do e-mail publicationId=${publication.id}: ${err?.message ?? err}`,
        );
      }
    }

    return outcome;
  }

  // Backend: o build de master publica o executavel numa pasta de rede. Avisa
  // so quando a versao muda, senao todo merge viraria e-mail.
  async notifyArtifactRelease(args: {
    buildId: number;
    version?: string | null;
    artifactPath?: string | null;
  }) {
    const build = await this.buildRepository.findOne({
      where: { id: args.buildId },
    });
    if (!build) {
      throw new NotFoundException(`Build ${args.buildId} nao encontrado`);
    }

    const repo = await this.repoRepository.findOne({
      where: { id: build.repoId },
    });
    if (!repo) {
      throw new NotFoundException('Repositorio do build nao encontrado');
    }

    const version = String(args.version ?? '').trim() || null;

    const previous = await this.publicationRepository.findOne({
      where: {
        repositoryId: repo.id,
        distributionType: PublicationDistributionType.ARTIFACT,
        status: PublicationStatus.SUCCESS,
      },
      order: { createdAt: 'DESC' },
    });

    if (previous && previous.versionName === version) {
      this.logger.log(
        `Artifact release sem mudanca de versao repo=${repo.owner}/${repo.name} versao=${version}; notificacao ignorada`,
      );
      return {
        notified: false,
        skipped: true,
        reason: 'versao inalterada desde a ultima notificacao',
        version,
      };
    }

    const publication = this.publicationRepository.create({
      buildId: build.id,
      repositoryId: repo.id,
      platform: PublicationPlatform.BACKEND,
      distributionType: PublicationDistributionType.ARTIFACT,
      track: null,
      commitSha: build.commitSha ?? '',
      // Nao ha artefato hasheavel acessivel aqui; o commit identifica a entrega.
      artifactHash: build.commitSha ?? String(build.id),
      versionCode: null,
      versionName: version,
      appName: repo.name,
      provider: PublicationProvider.NETWORK_SHARE,
      downloadUrl: args.artifactPath ?? null,
      status: PublicationStatus.SUCCESS,
      releaseNotes: null,
    });
    await this.publicationRepository.save(publication);

    try {
      // Primeira notificacao do repo nao tem publicacao anterior para comparar;
      // cai no build de master bem-sucedido anterior a este.
      const previousBuild = await this.buildRepository.findOne({
        where: {
          repoId: repo.id,
          ref: repo.defaultBranch || 'master',
          status: BuildStatus.SUCCESS,
          id: LessThan(build.id),
        },
        order: { id: 'DESC' },
      });

      const { tasks, subjects } = await this.collectReleaseTasks({
        repo,
        publicationId: publication.id,
        headSha: build.commitSha ?? '',
        scope: { distributionType: PublicationDistributionType.ARTIFACT },
        fallbackBaselineSha: previousBuild?.commitSha ?? null,
      });

      publication.tasks = tasks;
      publication.releaseNotes = await this.releaseNotesAi.generate({
        appName: repo.name,
        tasks,
        commitSubjects: subjects,
      });
      publication.changeSummary = await this.buildChangeSummary(repo, tasks);

      await this.publicationRepository.save(publication);
    } catch (err: any) {
      this.logger.warn(
        `Falha ao montar dados do artifact release publicationId=${publication.id}: ${err?.message ?? err}`,
      );
    }

    const outcome = await this.sendReleaseEmail({ repo, build, publication });

    return {
      notified: outcome.sent,
      skipped: false,
      publicationId: publication.id,
      version,
      tasks: publication.tasks ?? [],
      reason: outcome.reason,
    };
  }

  // Reenvio manual: permite testar/reenviar sem precisar publicar em producao.
  async resendReleaseEmail(publicationId: number, to?: string[]) {
    const publication = await this.publicationRepository.findOne({
      where: { id: publicationId },
    });
    if (!publication) {
      throw new NotFoundException(`Publicacao ${publicationId} nao encontrada`);
    }
    if (publication.status !== PublicationStatus.SUCCESS) {
      throw new BadRequestException(
        `Publicacao ${publicationId} nao esta com status SUCCESS`,
      );
    }

    const repo = await this.repoRepository.findOne({
      where: { id: publication.repositoryId },
    });
    const build = await this.buildRepository.findOne({
      where: { id: publication.buildId },
    });
    if (!repo || !build) {
      throw new NotFoundException('Repositorio ou build da publicacao nao encontrado');
    }

    const outcome = await this.sendReleaseEmail({
      repo,
      build,
      publication,
      recipientsOverride: to?.length ? to : undefined,
    });

    return {
      publicationId: publication.id,
      to: to?.length ? to : '(RELEASE_EMAIL_TO)',
      ...outcome,
    };
  }

  private async hashFileSha256(filePath: string) {
    const exists = await fs.promises
      .access(filePath)
      .then(() => true)
      .catch(() => false);
    if (!exists) {
      throw new BadRequestException(
        this.i18n.t('publication.artifact_file_missing', { path: filePath }),
      );
    }

    return new Promise<string>((resolve, reject) => {
      const hash = createHash('sha256');
      const stream = fs.createReadStream(filePath);
      stream.on('error', reject);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
    });
  }

  private async getBuildWithArtifact(buildId: number) {
    const build = await this.buildRepository.findOne({ where: { id: buildId } });
    if (!build) {
      throw new NotFoundException(this.i18n.t('publication.build_not_found'));
    }

    if (!build.artifactPath) {
      throw new BadRequestException(this.i18n.t('publication.artifact_missing'));
    }

    if (build.status !== BuildStatus.SUCCESS) {
      throw new BadRequestException(this.i18n.t('publication.build_not_success'));
    }

    return build;
  }

  private async findSuccessfulPublication(args: {
    repositoryId: number;
    platform: PublicationPlatform;
    distributionType: PublicationDistributionType;
    track: string | null;
    commitSha: string;
    artifactHash: string;
  }) {
    const qb = this.publicationRepository
      .createQueryBuilder('p')
      .where('p.repository_id = :repositoryId', {
        repositoryId: args.repositoryId,
      })
      .andWhere('p.platform = :platform', { platform: args.platform })
      .andWhere('p.distribution_type = :distributionType', {
        distributionType: args.distributionType,
      })
      .andWhere('p.commit_sha = :commitSha', { commitSha: args.commitSha })
      .andWhere('p.artifact_hash = :artifactHash', {
        artifactHash: args.artifactHash,
      })
      .andWhere('p.status = :status', { status: PublicationStatus.SUCCESS })
      .orderBy('p.createdAt', 'DESC')
      .limit(1);

    if (args.track == null) {
      qb.andWhere('p.track IS NULL');
    } else {
      qb.andWhere('p.track = :track', { track: args.track });
    }

    return qb.getOne();
  }

  private async reserveVersionCode(args: {
    repositoryId: number;
    platform: PublicationPlatform;
    track: string;
  }) {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(VersionCodeStateEntity);
      const qb = repo
        .createQueryBuilder('state')
        .setLock('pessimistic_write')
        .where('state.repository_id = :repositoryId', {
          repositoryId: args.repositoryId,
        })
        .andWhere('state.platform = :platform', { platform: args.platform })
        .andWhere('state.track = :track', { track: args.track });

      let state = await qb.getOne();
      if (!state) {
        state = repo.create({
          repositoryId: args.repositoryId,
          platform: args.platform,
          track: args.track,
          nextVersionCode: 2,
          lastReservedAt: new Date(),
        });
        await repo.save(state);
        return 1;
      }

      const reserved = state.nextVersionCode;
      state.nextVersionCode = reserved + 1;
      state.lastReservedAt = new Date();
      await repo.save(state);
      return reserved;
    });
  }

  async plan(dto: PlanPublicationDto) {
    const build = await this.getBuildWithArtifact(dto.buildId);
    const platform = dto.platform ?? PublicationPlatform.ANDROID;
    const distribution = this.resolveDistributionForBuild({
      build,
      requestedTrack: dto.track,
      productionReady: await this.getRepoProductionReady(build.repoId),
    });
    const artifactHash = await this.hashFileSha256(build.artifactPath!);

    const existing = await this.findSuccessfulPublication({
      repositoryId: build.repoId,
      platform,
      distributionType: distribution.distributionType,
      track: distribution.track,
      commitSha: build.commitSha,
      artifactHash,
    });

    if (existing) {
      return {
        ok: true,
        alreadyPublished: true,
        skipUpload: true,
        skipVersionCode: true,
        publicationId: existing.id,
        versionCode: existing.versionCode,
        message: this.i18n.t('publication.already_exists'),
      };
    }

    return {
      ok: true,
      alreadyPublished: false,
      skipUpload: false,
      skipVersionCode:
        distribution.distributionType ===
        PublicationDistributionType.INTERNAL_APP_SHARING,
      repositoryId: build.repoId,
      platform,
      distributionType: distribution.distributionType,
      track: distribution.track,
      commitSha: build.commitSha,
      artifactHash,
      message: this.i18n.t('publication.ready_to_publish'),
    };
  }

  async create(dto: CreatePublicationDto) {
    const build = await this.getBuildWithArtifact(dto.buildId);
    const platform = dto.platform ?? PublicationPlatform.ANDROID;
    const distribution = this.resolveDistributionForBuild({
      build,
      requestedTrack: dto.track,
      productionReady: await this.getRepoProductionReady(build.repoId),
    });
    const provider = dto.provider ?? PublicationProvider.GOOGLE_PLAY;
    const artifactHash = await this.hashFileSha256(build.artifactPath!);

    const existing = await this.findSuccessfulPublication({
      repositoryId: build.repoId,
      platform,
      distributionType: distribution.distributionType,
      track: distribution.track,
      commitSha: build.commitSha,
      artifactHash,
    });

    if (existing) {
      return {
        ok: true,
        alreadyPublished: true,
        skipUpload: true,
        skipVersionCode: true,
        publicationId: existing.id,
        versionCode: existing.versionCode,
        message: this.i18n.t('publication.already_exists'),
      };
    }

    const shouldReserveVersionCode =
      distribution.distributionType === PublicationDistributionType.TRACK;
    const versionCode = shouldReserveVersionCode
      ? await this.reserveVersionCode({
          repositoryId: build.repoId,
          platform,
          track: distribution.track ?? 'internal',
        })
      : null;

    const publication = await this.publicationRepository.save(
      this.publicationRepository.create({
        buildId: build.id,
        repositoryId: build.repoId,
        platform,
        distributionType: distribution.distributionType,
        track: distribution.track,
        commitSha: build.commitSha,
        artifactHash,
        versionCode,
        provider,
        externalReleaseId: null,
        downloadUrl: null,
        certificateFingerprint: null,
        expiresAt: null,
        status: PublicationStatus.PENDING,
        releaseNotes: dto.releaseNotes ?? null,
      }),
    );

    return {
      ok: true,
      alreadyPublished: false,
      skipUpload: false,
      skipVersionCode: !shouldReserveVersionCode,
      publicationId: publication.id,
      versionCode,
      distributionType: publication.distributionType,
      track: publication.track,
      message: shouldReserveVersionCode
        ? this.i18n.t('publication.created_pending')
        : this.i18n.t('publication.created_pending_internal_sharing'),
    };
  }

  async execute(id: number, dto: ExecutePublicationDto) {
    const publication = await this.publicationRepository.findOne({
      where: { id },
    });
    if (!publication) {
      throw new NotFoundException(this.i18n.t('publication.not_found'));
    }

    if (publication.status === PublicationStatus.SUCCESS) {
      return {
        ok: true,
        alreadyPublished: true,
        publicationId: publication.id,
        versionCode: publication.versionCode,
        message: this.i18n.t('publication.already_success'),
      };
    }

    const build = await this.getBuildWithArtifact(publication.buildId);

    this.logger.log(
      this.i18n.t('publication.execute_start', {
        publicationId: publication.id,
        distributionType: publication.distributionType,
        artifactPath: build.artifactPath ?? 'n/a',
        artifactHash: publication.artifactHash,
      }),
    );

    const existing = await this.findSuccessfulPublication({
      repositoryId: publication.repositoryId,
      platform: publication.platform,
      distributionType: publication.distributionType,
      track: publication.track,
      commitSha: publication.commitSha,
      artifactHash: publication.artifactHash,
    });

    if (existing && existing.id !== publication.id) {
      publication.status = PublicationStatus.SKIPPED;
      await this.publicationRepository.save(publication);
      return {
        ok: true,
        alreadyPublished: true,
        skipUpload: true,
        skipVersionCode: true,
        publicationId: existing.id,
        versionCode: existing.versionCode,
        message: this.i18n.t('publication.already_exists'),
      };
    }

    const repo = await this.repoRepository.findOne({
      where: { id: publication.repositoryId },
    });
    if (!repo) {
      throw new NotFoundException(this.i18n.t('publication.repo_not_found'));
    }

    try {
      if (publication.provider === PublicationProvider.GOOGLE_PLAY) {
        if (publication.platform !== PublicationPlatform.ANDROID) {
          throw new BadRequestException(
            this.i18n.t('publication.google_play_android_only'),
          );
        }

        const packageName = String(repo.androidAppId ?? '').trim();
        if (!packageName) {
          throw new BadRequestException(
            this.i18n.t('publication.android_app_id_missing'),
          );
        }

        const serviceAccountJsonPath = this.getGooglePlayServiceAccountPath();
        if (!serviceAccountJsonPath) {
          throw new BadRequestException(
            this.i18n.t('publication.google_play_service_account_missing'),
          );
        }

        if (
          publication.distributionType ===
          PublicationDistributionType.INTERNAL_APP_SHARING
        ) {
          const internalSharingResult =
            await this.googlePlayPublisher.uploadInternalSharingArtifact(
              {
                serviceAccountJsonPath,
                packageName,
                artifactPath: build.artifactPath!,
              },
              { dryRun: dto.dryRun },
            );

          const expiresAt = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);
          publication.externalReleaseId =
            internalSharingResult.externalReleaseId ?? publication.externalReleaseId;
          publication.downloadUrl = internalSharingResult.downloadUrl;
          publication.certificateFingerprint =
            internalSharingResult.certificateFingerprint;
          publication.expiresAt = expiresAt;
          publication.versionCode = null;
          publication.status = PublicationStatus.SUCCESS;
          await this.publicationRepository.save(publication);

          this.logger.log(
            this.i18n.t('publication.execute_result', {
              publicationId: publication.id,
              distributionType: publication.distributionType,
              artifactPath: build.artifactPath ?? 'n/a',
              artifactHash: publication.artifactHash,
              downloadUrl: publication.downloadUrl ?? 'n/a',
            }),
          );

          const prCommentMessage = publication.downloadUrl
            ? this.buildPrCommentMessage({
                build,
                downloadUrl: publication.downloadUrl,
                expiresAt: publication.expiresAt,
              })
            : null;

          let prCommentPosted = false;
          let prCommentError: string | null = null;
          let taskNotificationSent = false;
          let taskNotificationError: string | null = null;

          if (prCommentMessage && build.prNumber != null && !internalSharingResult.dryRun) {
            try {
              await this.githubRepoService.postPrComment(
                repo.owner,
                repo.name,
                build.prNumber,
                prCommentMessage,
              );
              this.logger.log(
                this.i18n.t('publication.pr_comment_posted', {
                  publicationId: publication.id,
                  prNumber: build.prNumber,
                }),
              );
              prCommentPosted = true;
            } catch (commentErr: any) {
              prCommentError = commentErr?.message ?? String(commentErr);
              this.logger.warn(
                this.i18n.t('publication.pr_comment_failed', {
                  publicationId: publication.id,
                  prNumber: build.prNumber,
                  error: prCommentError,
                }),
              );
            }

            try {
              if (publication.downloadUrl && publication.expiresAt) {
                const notificationResult = await this.taskNotification.notifyBuildAvailable({
                  owner: repo.owner,
                  name: repo.name,
                  branch: build.ref,
                  prNumber: build.prNumber,
                  downloadUrl: publication.downloadUrl,
                  expiresAt: publication.expiresAt,
                });
                taskNotificationSent = notificationResult.sent;
                taskNotificationError = notificationResult.error;
              }
            } catch (notifyErr: any) {
              taskNotificationError = notifyErr?.message ?? String(notifyErr);
              this.logger.warn(
                `Task notification error: ${taskNotificationError}`,
              );
            }
          }

          return {
            ok: true,
            publicationId: publication.id,
            status: publication.status,
            distributionType: publication.distributionType,
            versionCode: publication.versionCode,
            externalReleaseId: publication.externalReleaseId,
            downloadUrl: publication.downloadUrl,
            certificateFingerprint: publication.certificateFingerprint,
            expiresAt: publication.expiresAt,
            prCommentMessage,
            prCommentPosted,
            prCommentError,
            taskNotificationSent,
            taskNotificationError,
            dryRun: internalSharingResult.dryRun,
          };
        }

        publication.releaseNotes = this.clampReleaseNotes(
          publication.releaseNotes,
        );

        const result = await this.googlePlayPublisher.publishBundle(
          {
            serviceAccountJsonPath,
            packageName,
            artifactPath: build.artifactPath!,
            track: publication.track ?? 'internal',
            versionCode: publication.versionCode,
            releaseNotes: publication.releaseNotes ?? undefined,
          },
          { dryRun: dto.dryRun },
        );

        publication.externalReleaseId = result.externalReleaseId;
        publication.versionCode =
          result.uploadedVersionCode ?? publication.versionCode;
        publication.status = PublicationStatus.SUCCESS;
        publication.downloadUrl = null;

        // Diretriz: ao publicar em producao, manter o Teste interno alinhado.
        if (
          !dto.dryRun &&
          (publication.track ?? '') === 'production' &&
          result.uploadedVersionCode
        ) {
          try {
            await this.googlePlayPublisher.assignVersionToTrack({
              serviceAccountJsonPath,
              packageName,
              track: 'internal',
              versionCode: result.uploadedVersionCode,
              releaseNotes: publication.releaseNotes ?? undefined,
            });
            this.logger.log(
              `Internal track aligned to production versionCode=${result.uploadedVersionCode} repo=${repo.owner}/${repo.name}`,
            );
          } catch (alignErr: any) {
            this.logger.warn(
              `Failed to align internal track: ${alignErr?.message ?? alignErr}`,
            );
          }
        }
        publication.certificateFingerprint = null;
        publication.expiresAt = null;
        await this.publicationRepository.save(publication);

        if (!dto.dryRun && (publication.track ?? '') === 'production') {
          await this.notifyProductionRelease({ repo, build, publication });
        }

        this.logger.log(
          this.i18n.t('publication.execute_result', {
            publicationId: publication.id,
            distributionType: publication.distributionType,
            artifactPath: build.artifactPath ?? 'n/a',
            artifactHash: publication.artifactHash,
            downloadUrl: publication.downloadUrl ?? 'n/a',
          }),
        );

        let prCommentMessage: string | null = null;
        let prCommentPosted = false;
        let prCommentError: string | null = null;
        let taskNotificationSent = false;
        let taskNotificationError: string | null = null;
        let taskNotificationSkippedReason: string | null = null;

        if (build.prNumber != null && !result.dryRun) {
          const optInUrl = String(repo.playInternalTestingUrl ?? '').trim();
          prCommentMessage = this.buildInternalTrackComment({
            build,
            versionCode: publication.versionCode,
            optInUrl,
          });

          try {
            await this.githubRepoService.postPrComment(
              repo.owner,
              repo.name,
              build.prNumber,
              prCommentMessage,
            );
            prCommentPosted = true;
            this.logger.log(
              this.i18n.t('publication.pr_comment_posted', {
                publicationId: publication.id,
                prNumber: build.prNumber,
              }),
            );
          } catch (commentErr: any) {
            prCommentError = commentErr?.message ?? String(commentErr);
            this.logger.warn(
              this.i18n.t('publication.pr_comment_failed', {
                publicationId: publication.id,
                prNumber: build.prNumber,
                error: prCommentError,
              }),
            );
          }

          if (optInUrl) {
            try {
              const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
              const notificationResult =
                await this.taskNotification.notifyBuildAvailable({
                  owner: repo.owner,
                  name: repo.name,
                  branch: build.ref,
                  prNumber: build.prNumber,
                  downloadUrl: optInUrl,
                  expiresAt,
                });
              taskNotificationSent = notificationResult.sent;
              taskNotificationError = notificationResult.error;
            } catch (notifyErr: any) {
              taskNotificationError = notifyErr?.message ?? String(notifyErr);
              this.logger.warn(`Task notification error: ${taskNotificationError}`);
            }
          } else {
            // Sem link de opt-in: nao da pra notificar o atendimento (webhook exige downloadUrl).
            taskNotificationSkippedReason =
              'playInternalTestingUrl nao configurado no repo';
            this.logger.warn(
              `Task notification skipped (sem playInternalTestingUrl) publicationId=${publication.id} repo=${repo.owner}/${repo.name} pr=${build.prNumber}`,
            );
          }
        }

        return {
          ok: true,
          publicationId: publication.id,
          status: publication.status,
          distributionType: publication.distributionType,
          versionCode: publication.versionCode,
          externalReleaseId: publication.externalReleaseId,
          downloadUrl: publication.downloadUrl,
          prCommentMessage,
          prCommentPosted,
          prCommentError,
          taskNotificationSent,
          taskNotificationError,
          taskNotificationSkippedReason,
          dryRun: result.dryRun,
        };
      }

      throw new BadRequestException(
        this.i18n.t('publication.provider_not_supported', {
          provider: publication.provider,
        }),
      );
    } catch (err: any) {
      const message =
        err instanceof HttpException
          ? JSON.stringify(err.getResponse())
          : (err?.message ?? String(err));

      publication.status = PublicationStatus.FAILED;
      publication.errorMessage = message;
      await this.publicationRepository.save(publication);

      if (err instanceof HttpException) {
        throw err;
      }

      this.logger.error(
        this.i18n.t('publication.execute_error', {
          publicationId: publication.id,
          message,
        }),
      );
      throw new BadRequestException(message);
    }
  }

  async updateStatus(id: number, dto: UpdatePublicationStatusDto) {
    const publication = await this.publicationRepository.findOne({
      where: { id },
    });
    if (!publication) {
      throw new NotFoundException(this.i18n.t('publication.not_found'));
    }

    publication.status = dto.status;
    if (dto.externalReleaseId) {
      publication.externalReleaseId = dto.externalReleaseId;
    }

    return this.publicationRepository.save(publication);
  }

  // Feed de releases de producao para o atendimento montar o painel deles.
  async listReleases(args: ListReleasesDto) {
    // Apps (track de producao) e backends (executavel na pasta de rede) no
    // mesmo feed: o painel do atendimento quer uma lista unica do que saiu.
    const qb = this.publicationRepository
      .createQueryBuilder('p')
      .where('(p.track = :track OR p.distributionType = :artifact)', {
        track: 'production',
        artifact: PublicationDistributionType.ARTIFACT,
      })
      .andWhere('p.status = :status', { status: PublicationStatus.SUCCESS })
      .orderBy('p.updatedAt', 'DESC')
      .limit(args.limit ?? 50);

    if (args.repositoryId) {
      qb.andWhere('p.repositoryId = :repositoryId', {
        repositoryId: args.repositoryId,
      });
    }

    const publications = await qb.getMany();
    const repoIds = [...new Set(publications.map((p) => p.repositoryId))];
    const repos = repoIds.length
      ? await this.repoRepository.findBy({ id: In(repoIds) })
      : [];
    const repoById = new Map(repos.map((r) => [r.id, r]));

    return publications.map((p) => {
      const repo = repoById.get(p.repositoryId);
      return {
        id: p.id,
        app: p.appName || repo?.name || null,
        repository: repo ? `${repo.owner}/${repo.name}` : null,
        version: p.versionName,
        versionCode: p.versionCode,
        publishedAt: p.updatedAt,
        commitSha: p.commitSha,
        releaseNotes: p.releaseNotes,
        tasks: p.tasks ?? [],
        emailSent: p.emailSent,
        emailError: p.emailError,
        kind:
          p.distributionType === PublicationDistributionType.ARTIFACT
            ? 'backend'
            : 'app',
        artifactPath:
          p.distributionType === PublicationDistributionType.ARTIFACT
            ? p.downloadUrl
            : null,
        playStoreUrl: repo?.androidAppId
          ? `https://play.google.com/store/apps/details?id=${repo.androidAppId}`
          : null,
      };
    });
  }

  async list(args: ListPublicationsDto) {
    const qb = this.publicationRepository
      .createQueryBuilder('p')
      .orderBy('p.createdAt', 'DESC')
      .limit(100);

    if (args.buildId) qb.andWhere('p.buildId = :buildId', { buildId: args.buildId });
    if (args.repositoryId) {
      qb.andWhere('p.repositoryId = :repositoryId', {
        repositoryId: args.repositoryId,
      });
    }
    if (args.platform) qb.andWhere('p.platform = :platform', { platform: args.platform });
    if (args.status) qb.andWhere('p.status = :status', { status: args.status });

    return qb.getMany();
  }
}
