import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, IsNull } from 'typeorm';
import { RepoEntity } from '../../shared/src/db/entities/repo.entity';
import {
  BuildEntity,
  BuildStatus,
  BuildTrigger,
} from '../../shared/src/db/entities/build.entity';
import { BuildRefStateEntity } from '../../shared/src/db/entities/build-ref-state.entity';
import { RepoType } from '../../shared/src/db/entities/repo-type.enum';
import { GitHubService } from './github.service';
import * as fs from 'fs';
import * as path from 'path';
import { I18nService } from '../../shared/src/i18n/i18n.service';
import { AlertEmailService } from '../../shared/src/notifications/alert-email.service';

@Injectable()
export class BuildSyncService {
  private readonly logger = new Logger(BuildSyncService.name);

  private shouldAlwaysRetryFailedBuilds() {
    return (
      String(process.env.RETRY_FAILED_BUILDS_ALWAYS ?? 'true').toLowerCase() !==
      'false'
    );
  }

  private isPrOnlyBuildsModeForRepo(repo: RepoEntity) {
    if (repo.type === RepoType.FLUTTER) {
      const allowFlutterDefaultBranch =
        String(process.env.FLUTTER_BUILD_DEFAULT_BRANCH ?? 'false').toLowerCase() ===
        'true';
      if (!allowFlutterDefaultBranch) {
        return true;
      }
    }

    const prOnlyEnabled =
      String(process.env.PR_ONLY_BUILDS ?? 'false').toLowerCase() === 'true';
    return prOnlyEnabled && repo.type === RepoType.FLUTTER;
  }

  constructor(
    @InjectRepository(RepoEntity)
    private readonly repoRepository: Repository<RepoEntity>,
    @InjectRepository(BuildEntity)
    private readonly buildRepository: Repository<BuildEntity>,
    @InjectRepository(BuildRefStateEntity)
    private readonly refStateRepository: Repository<BuildRefStateEntity>,
    private readonly github: GitHubService,
    private readonly i18n: I18nService,
    private readonly alertEmail: AlertEmailService,
  ) {}

  private normalizeRepoKey(owner: string, name: string) {
    return `${owner}/${name}`.trim().toLowerCase();
  }

  private getIgnoredRepoKeys() {
    const raw = String(process.env.REPO_IGNORE_LIST ?? '').trim();
    if (!raw) {
      return new Set<string>();
    }

    return new Set(
      raw
        .split(/[;,]/g)
        .map((item) => item.trim().toLowerCase())
        .filter((item) => item.includes('/')),
    );
  }

  private isIgnoredRepo(repo: RepoEntity) {
    const key = this.normalizeRepoKey(repo.owner, repo.name);
    return this.getIgnoredRepoKeys().has(key);
  }

  private isRepoNotFoundError(message: string) {
    return /github api\s*404|not found/i.test(message);
  }

  private async notifyRepoNotFoundByEmail(args: {
    repo: RepoEntity;
    stage: string;
    error: string;
  }) {
    const repoFullName = `${args.repo.owner}/${args.repo.name}`;
    await this.alertEmail.sendAlert({
      key: `repo-not-found:${repoFullName}:${args.stage}`,
      subject: `[node-project-builder] Repositorio inexistente ou inacessivel: ${repoFullName}`,
      text: [
        'Falha ao sincronizar repositorio no GitHub.',
        '',
        `Repositorio: ${repoFullName}`,
        `Etapa: ${args.stage}`,
        `Erro: ${args.error}`,
      ].join('\n'),
    });
  }

  private getExecutablesDir() {
    return process.env.EXECUTABLES_DIR ?? '';
  }

  private getCooldownMs() {
    const value = Number(process.env.BUILD_COOLDOWN_MS ?? 60000);
    return Number.isFinite(value) ? value : 60000;
  }

  private getRunningBuildStaleMs() {
    const value = Number(process.env.RUNNING_BUILD_STALE_MS ?? 3600000);
    return Number.isFinite(value) && value >= 0 ? value : 3600000;
  }

  private isRunningBuildStale(build: BuildEntity) {
    if (build.status !== BuildStatus.RUNNING) {
      return false;
    }

    const referenceTime =
      build.updatedAt instanceof Date
        ? build.updatedAt.getTime()
        : new Date(build.updatedAt).getTime();

    if (!Number.isFinite(referenceTime)) {
      return true;
    }

    return Date.now() - referenceTime > this.getRunningBuildStaleMs();
  }

  private async resolveActiveBlockingBuild(args: {
    repoId: number;
    sha: string;
    repoOwner?: string;
    repoName?: string;
    ref?: string;
    prNumber?: number | null;
    repoType?: RepoType;
  }) {
    const activeBuild = await this.buildRepository.findOne({
      where: {
        repoId: args.repoId,
        commitSha: args.sha,
        status: In([BuildStatus.QUEUED, BuildStatus.RUNNING]),
      },
      order: { createdAt: 'DESC' },
    });

    if (!activeBuild) {
      return null;
    }

    if (!this.isRunningBuildStale(activeBuild)) {
      return activeBuild;
    }

    const staleNote =
      '[sync] Build RUNNING marcado como FAILED por timeout de stale build';
    const nextLog = activeBuild.log ? `${activeBuild.log}\n${staleNote}` : staleNote;
    await this.buildRepository.update(activeBuild.id, {
      status: BuildStatus.FAILED,
      log: nextLog,
    });

    const repoLabel =
      args.repoOwner && args.repoName
        ? `${args.repoOwner}/${args.repoName}`
        : `repoId:${args.repoId}`;
    const targetLabel =
      args.prNumber != null
        ? `PR #${args.prNumber}`
        : `branch ${args.ref ?? activeBuild.ref ?? 'n/a'}`;
    const referenceTime =
      activeBuild.updatedAt instanceof Date
        ? activeBuild.updatedAt.getTime()
        : new Date(activeBuild.updatedAt).getTime();
    const staleAgeMinutes = Number.isFinite(referenceTime)
      ? Math.max(0, Math.round((Date.now() - referenceTime) / 60000))
      : null;
    const staleThresholdMinutes = Math.round(this.getRunningBuildStaleMs() / 60000);

    this.logger.warn(
      `Marked stale RUNNING build as FAILED buildId=${activeBuild.id} repo=${repoLabel} ref=${activeBuild.ref} sha=${args.sha}`,
    );

    const isExecutableRepo =
      args.repoType === RepoType.TYPESCRIPT || args.repoType === RepoType.ANGULAR;
    if (isExecutableRepo && activeBuild.prNumber != null && args.repoOwner && args.repoName) {
      const staleComment = [
        `⏱️ Build #${activeBuild.id} travou e foi abortado por timeout de inatividade.`,
        `- Repo: ${args.repoOwner}/${args.repoName}`,
        `- Branch: ${activeBuild.ref}`,
        staleAgeMinutes != null
          ? `- Tempo sem resposta: ~${staleAgeMinutes} min (limite: ${staleThresholdMinutes} min)`
          : `- Limite: ${staleThresholdMinutes} min`,
        '',
        'Um novo build foi enfileirado automaticamente para o mesmo commit.',
      ].join('\n');
      try {
        await this.github.postPullRequestComment({
          owner: args.repoOwner,
          repo: args.repoName,
          prNumber: activeBuild.prNumber,
          body: staleComment,
        });
        this.logger.log(
          `Stale build PR comment posted buildId=${activeBuild.id} repo=${repoLabel} pr=${activeBuild.prNumber}`,
        );
      } catch (commentErr: any) {
        this.logger.warn(
          `Stale build PR comment failed buildId=${activeBuild.id} repo=${repoLabel}: ${commentErr?.message ?? String(commentErr)}`,
        );
      }
    }

    await this.alertEmail.sendAlert({
      key: `stale-running-build:${activeBuild.id}`,
      subject: `[node-project-builder] Build RUNNING travado: #${activeBuild.id}`,
      text: [
        'Um build RUNNING foi marcado como FAILED para permitir novo processamento.',
        '',
        `Build ID: ${activeBuild.id}`,
        `Repositorio: ${repoLabel}`,
        `Ref original: ${activeBuild.ref}`,
        `Escopo novo processamento: ${targetLabel}`,
        `SHA: ${args.sha}`,
        `Motivo: build em RUNNING ultrapassou ${staleThresholdMinutes} min sem atualizar status.`,
        staleAgeMinutes != null
          ? `Tempo sem atualizar: ~${staleAgeMinutes} min`
          : 'Tempo sem atualizar: n/a',
        '',
        'Novo processamento = novo build para o mesmo repositorio/ref/PR e mesmo SHA atual.',
      ].join('\n'),
    });

    return null;
  }

  private async hasActiveBuild(args: {
    repoId: number;
    sha: string;
    repoOwner?: string;
    repoName?: string;
    ref?: string;
    prNumber?: number | null;
    repoType?: RepoType;
  }) {
    return this.resolveActiveBlockingBuild(args);
  }

  private buildRefKey(ref: string, prNumber: number | null) {
    return prNumber ? `pr:${prNumber}` : `branch:${ref}`;
  }

  private async getRefState(repoId: number, refKey: string) {
    return this.refStateRepository.findOne({ where: { repoId, refKey } });
  }

  private async upsertRefState(args: {
    repoId: number;
    refKey: string;
    ref: string;
    prNumber: number | null;
    sha: string;
    enqueuedAt: Date;
  }) {
    const existing = await this.getRefState(args.repoId, args.refKey);
    if (existing) {
      existing.lastSha = args.sha;
      existing.ref = args.ref;
      existing.prNumber = args.prNumber;
      existing.lastEnqueuedAt = args.enqueuedAt;
      return this.refStateRepository.save(existing);
    }

    return this.refStateRepository.save(
      this.refStateRepository.create({
        repoId: args.repoId,
        refKey: args.refKey,
        ref: args.ref,
        prNumber: args.prNumber,
        lastSha: args.sha,
        lastEnqueuedAt: args.enqueuedAt,
      }),
    );
  }

  private async enqueueBuild(args: {
    repo: RepoEntity;
    trigger: BuildTrigger;
    ref: string;
    sha: string;
    prNumber: number | null;
    ignoreCooldown?: boolean;
    force?: boolean;
    releaseTarget?: string | null;
    releaseNotes?: string | null;
  }) {
    this.logger.log(
      this.i18n.t('build_sync.eval', {
        owner: args.repo.owner,
        name: args.repo.name,
        ref: args.ref,
        pr: args.prNumber ?? 'branch',
        sha: args.sha,
      }),
    );
    if (args.force) {
      this.logger.log(
        this.i18n.t('build_sync.force', {
          owner: args.repo.owner,
          name: args.repo.name,
          ref: args.ref,
          pr: args.prNumber ?? 'branch',
        }),
      );
    }
    const refKey = this.buildRefKey(args.ref, args.prNumber);
    const state = await this.getRefState(args.repo.id, refKey);
    if (!args.force && state && state.lastSha === args.sha) {
      const prNumberCriteria =
        args.prNumber === null ? IsNull() : args.prNumber;

      const latestForSameSha = await this.buildRepository.findOne({
        where: {
          repoId: args.repo.id,
          ref: args.ref,
          prNumber: prNumberCriteria,
          commitSha: args.sha,
        },
        order: { createdAt: 'DESC' },
      });

      if (latestForSameSha?.status === BuildStatus.SUCCESS) {
        this.logger.log(
          this.i18n.t('build_sync.skip_success', {
            owner: args.repo.owner,
            name: args.repo.name,
            ref: args.ref,
            pr: args.prNumber ?? 'branch',
          }),
        );
        return false;
      }

      const attemptsForSameSha = await this.buildRepository.count({
        where: {
          repoId: args.repo.id,
          ref: args.ref,
          prNumber: prNumberCriteria,
          commitSha: args.sha,
        },
      });

      if (!this.shouldAlwaysRetryFailedBuilds()) {
        this.logger.log(
          this.i18n.t('build_sync.skip_same_sha_after_retry', {
            owner: args.repo.owner,
            name: args.repo.name,
            ref: args.ref,
            pr: args.prNumber ?? 'branch',
            attempts: attemptsForSameSha,
          }),
        );
        return false;
      }

      this.logger.log(
        this.i18n.t('build_sync.retry_same_sha', {
          owner: args.repo.owner,
          name: args.repo.name,
          ref: args.ref,
          pr: args.prNumber ?? 'branch',
          attempts: attemptsForSameSha,
          maxAttempts: 'unlimited',
        }),
      );
    }

    if (!args.force && !args.ignoreCooldown && state?.lastEnqueuedAt) {
      const elapsed = Date.now() - state.lastEnqueuedAt.getTime();
      if (elapsed < this.getCooldownMs()) {
        this.logger.log(
          this.i18n.t('build_sync.skip_cooldown', {
            owner: args.repo.owner,
            name: args.repo.name,
            ref: args.ref,
            pr: args.prNumber ?? 'branch',
          }),
        );
        return false;
      }
    }

    if (!args.force) {
      const queued = await this.hasActiveBuild({
        repoId: args.repo.id,
        sha: args.sha,
        repoOwner: args.repo.owner,
        repoName: args.repo.name,
        ref: args.ref,
        prNumber: args.prNumber,
        repoType: args.repo.type,
      });
      if (queued) {
        this.logger.log(
          this.i18n.t('build_sync.skip_active', {
            owner: args.repo.owner,
            name: args.repo.name,
            ref: args.ref,
            pr: args.prNumber ?? 'branch',
            buildId: queued.id,
          }),
        );
        return false;
      }
    }

    const createdBuild = await this.buildRepository.save(
      this.buildRepository.create({
        repoId: args.repo.id,
        trigger: args.trigger,
        ref: args.ref,
        commitSha: args.sha,
        prNumber: args.prNumber,
        status: BuildStatus.QUEUED,
        releaseTarget: args.releaseTarget ?? null,
        releaseNotes: args.releaseNotes ?? null,
      }),
    );

    this.logger.log(
      this.i18n.t('build_sync.enqueued', {
        owner: args.repo.owner,
        name: args.repo.name,
        ref: args.ref,
        pr: args.prNumber ?? 'branch',
        buildId: createdBuild.id,
      }),
    );

    await this.upsertRefState({
      repoId: args.repo.id,
      refKey,
      ref: args.ref,
      prNumber: args.prNumber,
      sha: args.sha,
      enqueuedAt: new Date(),
    });

    return true;
  }

  private async cleanupClosedPrExecutables(
    repo: RepoEntity,
    openPrs: Set<number>,
  ) {
    const baseDir = this.getExecutablesDir();
    if (!baseDir) return;

    const repoDir = path.join(baseDir, repo.name);
    const exists = await fs.promises
      .access(repoDir)
      .then(() => true)
      .catch(() => false);

    if (!exists) return;

    const entries = await fs.promises.readdir(repoDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!/^[0-9]+$/.test(entry.name)) continue;

      const prNumber = Number(entry.name);
      if (openPrs.has(prNumber)) continue;

      const fullPath = path.join(repoDir, entry.name);
      await fs.promises.rm(fullPath, { recursive: true, force: true });
      this.logger.log(this.i18n.t('build_sync.closed_pr_removed', { path: fullPath }));
    }
  }

  async syncRepo(repo: RepoEntity, options?: { ignoreCooldown?: boolean }) {
    if (this.isIgnoredRepo(repo)) {
      this.logger.log(
        `Repository ${repo.owner}/${repo.name} ignored by REPO_IGNORE_LIST`,
      );
      return;
    }

    this.logger.log(
      this.i18n.t('build_sync.fetch_open_prs', {
        owner: repo.owner,
        name: repo.name,
      }),
    );
    let openPrs: { number: number; sha: string; ref: string }[] = [];
    try {
      openPrs = await this.github.listOpenPulls(repo.owner, repo.name);
    } catch (err: any) {
      const message = err?.message ?? String(err);
      this.logger.error(
        this.i18n.t('build_sync.fetch_open_prs_failed', {
          owner: repo.owner,
          name: repo.name,
          error: message,
        }),
      );
      if (this.isRepoNotFoundError(message)) {
        await this.notifyRepoNotFoundByEmail({
          repo,
          stage: 'list-open-prs',
          error: message,
        });
      }
      return;
    }

    this.logger.log(
      this.i18n.t('build_sync.open_prs_found', {
        count: openPrs.length,
        owner: repo.owner,
        name: repo.name,
      }),
    );

    const openPrNumbers = new Set(openPrs.map((p) => p.number));
    await this.cleanupClosedPrExecutables(repo, openPrNumbers);

    for (const pr of openPrs) {
      if (!pr.sha || !pr.ref) continue;
      this.logger.log(
        this.i18n.t('build_sync.analyze_pr', {
          owner: repo.owner,
          name: repo.name,
          pr: pr.number,
          ref: pr.ref,
        }),
      );
      const created = await this.enqueueBuild({
        repo,
        trigger: BuildTrigger.PR,
        ref: pr.ref,
        sha: pr.sha,
        prNumber: pr.number,
        ignoreCooldown: options?.ignoreCooldown,
      });

      if (created) {
        this.logger.log(
          this.i18n.t('build_sync.pr_enqueued', {
            owner: repo.owner,
            name: repo.name,
            pr: pr.number,
          }),
        );
      }
    }

    if (this.isPrOnlyBuildsModeForRepo(repo)) {
      this.logger.log(
        this.i18n.t('build_sync.branch_skipped_pr_only', {
          owner: repo.owner,
          name: repo.name,
          branch: repo.defaultBranch,
          repoType: repo.type,
        }),
      );
      return;
    }

    try {
      this.logger.log(
        this.i18n.t('build_sync.fetch_branch', {
          branch: repo.defaultBranch,
          owner: repo.owner,
          name: repo.name,
        }),
      );
      const sha = await this.github.getBranchSha(
        repo.owner,
        repo.name,
        repo.defaultBranch,
      );
      if (sha) {
        const created = await this.enqueueBuild({
          repo,
          trigger: BuildTrigger.MERGE,
          ref: repo.defaultBranch,
          sha,
          prNumber: null,
          ignoreCooldown: options?.ignoreCooldown,
        });

        if (created) {
          this.logger.log(
            this.i18n.t('build_sync.branch_enqueued', {
              owner: repo.owner,
              name: repo.name,
              branch: repo.defaultBranch,
            }),
          );
        }
      }
    } catch (err: any) {
      const message = err?.message ?? String(err);
      this.logger.error(
        this.i18n.t('build_sync.branch_read_failed', {
          branch: repo.defaultBranch,
          owner: repo.owner,
          name: repo.name,
          error: message,
        }),
      );
      if (this.isRepoNotFoundError(message)) {
        await this.notifyRepoNotFoundByEmail({
          repo,
          stage: `read-branch:${repo.defaultBranch}`,
          error: message,
        });
      }
    }
  }

  async syncSelection(args: {
    repo: RepoEntity;
    prNumber?: number;
    ref?: string;
    force?: boolean;
    releaseTarget?: string | null;
    releaseNotes?: string | null;
    expectedSha?: string | null;
  }) {
    if (this.isIgnoredRepo(args.repo)) {
      return {
        ok: false,
        message: `Repository ${args.repo.owner}/${args.repo.name} ignored by REPO_IGNORE_LIST`,
      };
    }

    this.logger.log(
      this.i18n.t('build_sync.manual', {
        owner: args.repo.owner,
        name: args.repo.name,
        pr: args.prNumber ?? 'n/a',
        ref: args.ref ?? 'n/a',
      }),
    );
    if (args.prNumber) {
      let openPrs: { number: number; sha: string; ref: string }[] = [];
      try {
        openPrs = await this.github.listOpenPulls(
          args.repo.owner,
          args.repo.name,
        );
      } catch (err: any) {
        this.logger.error(
          this.i18n.t('build_sync.fetch_open_prs_failed', {
            owner: args.repo.owner,
            name: args.repo.name,
            error: err?.message ?? String(err),
          }),
        );
        return { ok: false, message: this.i18n.t('build_sync.failed_to_list_prs') };
      }

      const match = openPrs.find((pr) => pr.number === args.prNumber);
      if (!match?.sha || !match?.ref) {
        return { ok: false, message: this.i18n.t('build_sync.pr_not_found') };
      }

      const created = await this.enqueueBuild({
        repo: args.repo,
        trigger: BuildTrigger.PR,
        ref: match.ref,
        sha: match.sha,
        prNumber: match.number,
        force: args.force,
      });

      return { ok: true, enqueued: created, ref: match.ref, sha: match.sha };
    }

    // Release de master (production/internal) ignora o bloqueio de branch flutter.
    if (!args.releaseTarget && this.isPrOnlyBuildsModeForRepo(args.repo)) {
      return {
        ok: false,
        message: this.i18n.t('build_sync.manual_branch_blocked_pr_only'),
      };
    }

    const ref = args.ref?.trim() || args.repo.defaultBranch;
    if (!args.ref) {
      this.logger.log(
        this.i18n.t('build_sync.manual_default_branch', {
          branch: ref,
          owner: args.repo.owner,
          name: args.repo.name,
        }),
      );
    }
    try {
      // Em release com bump, a API ja conhece o SHA exato do commit (retorno do
      // PUT) e o passa em expectedSha. Usar direto evita o race de propagacao:
      // o getBranchSha le a REST do GitHub, que pode atrasar e devolver o SHA
      // antigo (foi o que enfileirou o commit errado uma vez).
      const sha = args.expectedSha
        ? args.expectedSha
        : await this.github.getBranchSha(
            args.repo.owner,
            args.repo.name,
            ref,
          );
      if (args.expectedSha) {
        this.logger.log(
          `[sync] usando expectedSha=${args.expectedSha} (release; ignora getBranchSha p/ evitar race)`,
        );
      }
      if (!sha) {
        return { ok: false, message: this.i18n.t('build_sync.sha_not_found') };
      }

      const created = await this.enqueueBuild({
        repo: args.repo,
        trigger: BuildTrigger.MERGE,
        ref,
        sha,
        prNumber: null,
        force: args.force,
        releaseTarget: args.releaseTarget,
        releaseNotes: args.releaseNotes,
      });

      return { ok: true, enqueued: created, ref, sha };
    } catch (err: any) {
      this.logger.error(
        this.i18n.t('build_sync.branch_read_failed', {
          branch: ref,
          owner: args.repo.owner,
          name: args.repo.name,
          error: err?.message ?? String(err),
        }),
      );
      return { ok: false, message: this.i18n.t('build_sync.branch_read_failed_code') };
    }
  }

  async syncAll(options?: { ignoreCooldown?: boolean }) {
    if (!process.env.GITHUB_TOKEN) {
      this.logger.error(this.i18n.t('build_sync.sync_skipped_token'));
      return;
    }

    this.logger.log(this.i18n.t('build_sync.search_active_repos'));
    const repos = await this.repoRepository.find({ where: { isActive: true } });
    if (repos.length === 0) return;

    const activeRepos = repos.filter((repo) => !this.isIgnoredRepo(repo));
    if (activeRepos.length !== repos.length) {
      this.logger.log(
        `Skipping ${repos.length - activeRepos.length} repositories by REPO_IGNORE_LIST`,
      );
    }

    this.logger.log(this.i18n.t('build_sync.sync_start', { count: activeRepos.length }));
    for (const repo of activeRepos) {
      this.logger.log(
        this.i18n.t('build_sync.repo_found', {
          owner: repo.owner,
          name: repo.name,
        }),
      );
      await this.syncRepo(repo, options);
    }
    this.logger.log(this.i18n.t('build_sync.done'));
  }
}
