import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  BuildEntity,
  BuildStatus,
  BuildTrigger,
} from '../../shared/src/db/entities/build.entity';
import { RepoEntity } from '../../shared/src/db/entities/repo.entity';
import { BuildLogger } from './build-logger';
import { BuildPreparationService } from './build-prep.service';
import { NodeBuilderService } from './node-builder.service';
import { AngularBuilderService } from './angular-builder.service';
import { FlutterBuilderService } from './flutter-builder.service';
import { JavaBuilderService } from './java-builder.service';
import { BuildSyncService } from './build-sync.service';
import { I18nService } from '../../shared/src/i18n/i18n.service';
import { RepoType } from '../../shared/src/db/entities/repo-type.enum';
import { AlertEmailService } from '../../shared/src/notifications/alert-email.service';
import { GitHubService } from './github.service';
import {
  getTaskNotificationAuthHeaders,
  getTaskNotificationDownloadBaseUrl,
  getTaskNotificationWebhookKey,
  getTaskNotificationWebhookUrl,
  tryDecodeTaskNotificationWebhookKey,
} from '../../shared/src/notifications/task-notification.config';
import { loggedFetch } from '../../shared/src/utils/http-logger';

@Injectable()
export class RunnerService implements OnModuleInit {
  private readonly logger = new Logger(RunnerService.name);
  private interval: NodeJS.Timeout;
  private syncInterval: NodeJS.Timeout;
  private worktreeCleanupInterval: NodeJS.Timeout;
  private syncRunning = false;
  private buildProcessing = false;

  private shouldKeepWorktreeForDebug() {
    return (
      String(process.env.WORKTREE_KEEP_FOR_DEBUG ?? 'false').toLowerCase() ===
      'true'
    );
  }

  private isAutoPublicationOnPrEnabled() {
    return (
      String(process.env.PUBLICATION_AUTO_ON_PR ?? 'true').toLowerCase() !==
      'false'
    );
  }

  private isAutoPublicationDryRun() {
    return (
      String(process.env.PUBLICATION_AUTO_DRY_RUN ?? 'true').toLowerCase() !==
      'false'
    );
  }

  private getApiBaseUrl() {
    const raw = String(
      process.env.API_INTERNAL_URL ??
        process.env.API_URL ??
        `http://localhost:${process.env.API_PORT ?? 2999}`,
    ).trim();

    return raw.replace(/\/$/, '');
  }

  private getTaskWebhookUrl() {
    return getTaskNotificationWebhookUrl();
  }

  private getTaskWebhookKey() {
    return getTaskNotificationWebhookKey();
  }

  private tryDecodeTaskWebhookKey(rawKey: string) {
    return tryDecodeTaskNotificationWebhookKey(rawKey);
  }

  private getTaskAuthHeaders(key: string): Record<string, string> {
    return getTaskNotificationAuthHeaders(key);
  }

  private resolveFlutterStoreUrl(build: BuildEntity) {
    const appId = String(build.repo?.androidAppId ?? '').trim();
    if (!appId) {
      return null;
    }

    return `https://play.google.com/store/apps/details?id=${encodeURIComponent(appId)}`;
  }

  private isDownloadUrl(value: string) {
    return /^(?:https?|ftp):\/\//i.test(String(value ?? '').trim());
  }

  private resolveExecutableDownloadUrl(artifactPath: string | null) {
    const rawPath = String(artifactPath ?? '').trim();
    if (!rawPath) {
      return null;
    }

    if (this.isDownloadUrl(rawPath)) {
      return rawPath;
    }

    const baseUrl = getTaskNotificationDownloadBaseUrl();
    if (!baseUrl) {
      const windowsPath = rawPath.replace(/\\/g, '/');
      const normalized = windowsPath.replace(/^[A-Za-z]:[\/]+/, '');
      return `ftp://${normalized}`.toLowerCase();
    }

    const execDir = String(process.env.EXECUTABLES_DIR ?? '').trim();
    let relative = rawPath;
    if (execDir) {
      const normPath = rawPath.replace(/\\/g, '/').toLowerCase();
      const normExec = execDir.replace(/\\/g, '/').toLowerCase();
      if (normPath.startsWith(normExec)) {
        relative = rawPath.slice(execDir.length);
      }
    }

    const safeRelative = relative
      .replace(/^[\\/]+/, '')
      .replace(/\\/g, '/')
      .split('/')
      .filter((segment) => segment.length > 0)
      .map((segment) => encodeURIComponent(segment))
      .join('/');

    return `${baseUrl.replace(/\/$/, '')}/${safeRelative}`;
  }

  private async notifyExecutableTaskStatus(build: BuildEntity) {
    if (!build.repo || build.prNumber == null) {
      this.logger.log(
        `Task notification skipped because build does not target a PR buildId=${build.id}`,
      );
      return;
    }

    // Flutter apps are distributed through the store (Google Play Internal App
    // Sharing). The store publication flow notifies the task with the real Play
    // download link (PublicationsService.notifyBuildAvailable), so the runner
    // must not send a notification here with the local build artifact path.
    if (build.repo.type === RepoType.FLUTTER) {
      this.logger.log(
        `Task notification skipped for Flutter build; store publication flow notifies with the Play link buildId=${build.id} repo=${build.repo.owner}/${build.repo.name} pr=${build.prNumber}`,
      );
      return;
    }

    const webhookUrl = this.getTaskWebhookUrl();
    if (!webhookUrl) {
      this.logger.log(
        `Task notification skipped because TASK_NOTIFICATION_WEBHOOK_URL is not configured buildId=${build.id} repo=${build.repo.owner}/${build.repo.name} pr=${build.prNumber}`,
      );
      return;
    }

    if (build.status !== BuildStatus.SUCCESS) {
      this.logger.log(
        `Task notification skipped because build status is not SUCCESS buildId=${build.id} status=${build.status} repo=${build.repo.owner}/${build.repo.name} pr=${build.prNumber}`,
      );
      return;
    }

    if (!build.artifactPath) {
      this.logger.warn(
        `Task notification skipped because build artifactPath is missing buildId=${build.id} repo=${build.repo.owner}/${build.repo.name} pr=${build.prNumber}`,
      );
      return;
    }

    const isJavaBuild = build.repo.type === RepoType.JAVA;
    const downloadUrl = this.resolveExecutableDownloadUrl(build.artifactPath ?? null);

    if (!isJavaBuild && !downloadUrl) {
      this.logger.warn(
        `Task notification skipped because downloadUrl could not be resolved buildId=${build.id} artifactPath=${build.artifactPath} repo=${build.repo.owner}/${build.repo.name} pr=${build.prNumber}`,
      );
      return;
    }

    this.logger.log(
      `Task notification will be sent buildId=${build.id} repo=${build.repo.owner}/${build.repo.name} pr=${build.prNumber} artifactPath=${build.artifactPath}` +
        (downloadUrl ? ` downloadUrl=${downloadUrl}` : ' no downloadUrl (Java build)'),
    );

    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

    const payload: Record<string, unknown> = {
      owner: build.repo.owner,
      name: build.repo.name,
      branch: build.ref,
      prNumber: build.prNumber,
      artifactPath: build.artifactPath,
      expiresAt,
    };

    if (downloadUrl) {
      payload.downloadUrl = downloadUrl;
    }

    const send = async (keyForHeaders: string) => {
      const res = await loggedFetch(webhookUrl, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          ...this.getTaskAuthHeaders(keyForHeaders),
        },
        body: JSON.stringify(payload),
      }, 'RunnerService.notifyExecutableTaskStatus() - Task Webhook Notification');

      const text = await res.text();
      if (!res.ok) {
        throw new Error(`Task webhook returned ${res.status}: ${text.slice(0, 300)}`);
      }
    };

    try {
      const rawKey = this.getTaskWebhookKey();
      const decodedKey = this.tryDecodeTaskWebhookKey(rawKey);
      const allowRetry = decodedKey && decodedKey !== rawKey;

      try {
        await send(rawKey);
      } catch (firstErr: any) {
        const firstMsg = firstErr?.message ?? String(firstErr);
        if (!allowRetry || !/returned 401/i.test(firstMsg)) {
          throw firstErr;
        }

        this.logger.warn(
          `Executable task notification got 401, retrying with decoded key buildId=${build.id}`,
        );
        await send(decodedKey);
      }

      this.logger.log(
        `Executable task notification sent buildId=${build.id} repo=${build.repo.owner}/${build.repo.name} pr=${build.prNumber}`,
      );
    } catch (err: any) {
      this.logger.warn(
        `Executable task notification failed buildId=${build.id} repo=${build.repo.owner}/${build.repo.name}: ${err?.message ?? String(err)}`,
      );
    }
  }

  private async autoCreateAndExecutePublication(build: BuildEntity) {
    const isRelease = !!build.releaseTarget;

    if (!isRelease && !this.isAutoPublicationOnPrEnabled()) {
      return null;
    }

    // Builds de release (master -> production/internal) publicam mesmo nao sendo PR.
    if (!isRelease && build.trigger !== BuildTrigger.PR) {
      return null;
    }

    const apiBaseUrl = this.getApiBaseUrl();
    const dryRun = this.isAutoPublicationDryRun();

    this.logger.log(
      this.i18n.t('runner.publication_auto_start', {
        buildId: build.id,
        dryRun,
        apiBaseUrl,
      }),
    );

    const createRes = await loggedFetch(`${apiBaseUrl}/publications`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        buildId: build.id,
        platform: 'android',
        track:
          build.releaseTarget ??
          process.env.PUBLICATION_DEFAULT_TRACK ??
          'internal',
        releaseNotes: build.releaseNotes ?? undefined,
        provider: 'google-play',
      }),
    }, 'RunnerService.autoCreateAndExecutePublication() - Create Publication');

    const createText = await createRes.text();
    let createData: any = null;
    try {
      createData = createText ? JSON.parse(createText) : null;
    } catch {
      createData = createText;
    }

    if (!createRes.ok) {
      throw new Error(
        this.i18n.t('runner.publication_auto_create_failed', {
          buildId: build.id,
          status: createRes.status,
          response: String(createText ?? ''),
        }),
      );
    }

    const publicationId = Number(createData?.publicationId);
    if (!Number.isFinite(publicationId)) {
      this.logger.warn(
        this.i18n.t('runner.publication_auto_skip_execute', {
          buildId: build.id,
          response: JSON.stringify(createData),
        }),
      );
      return null;
    }

    const executeRes = await loggedFetch(
      `${apiBaseUrl}/publications/${publicationId}/execute`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dryRun }),
      },
      'RunnerService.autoCreateAndExecutePublication() - Execute Publication',
    );

    const executeText = await executeRes.text();
    if (!executeRes.ok) {
      throw new Error(
        this.i18n.t('runner.publication_auto_execute_failed', {
          buildId: build.id,
          publicationId,
          status: executeRes.status,
          response: String(executeText ?? ''),
        }),
      );
    }

    this.logger.log(
      this.i18n.t('runner.publication_auto_done', {
        buildId: build.id,
        publicationId,
        response: executeText,
      }),
    );

    let taskNotificationSent = false;
    let taskNotificationSkippedReason: string | null = null;
    let taskNotificationError: string | null = null;
    let distributionType: string | null = null;
    try {
      const parsed = executeText ? JSON.parse(executeText) : null;
      if (parsed) {
        taskNotificationSent = Boolean(parsed.taskNotificationSent);
        taskNotificationSkippedReason =
          parsed.taskNotificationSkippedReason ?? null;
        taskNotificationError = parsed.taskNotificationError ?? null;
        distributionType = parsed.distributionType ?? null;
      }
    } catch {
      // resposta nao-JSON; segue sem resumo
    }
    return {
      taskNotificationSent,
      taskNotificationSkippedReason,
      taskNotificationError,
      distributionType,
      dryRun,
    };
  }

  constructor(
    @InjectRepository(BuildEntity)
    private readonly buildRepository: Repository<BuildEntity>,
    private readonly buildPreparation: BuildPreparationService,
    private readonly nodeBuilder: NodeBuilderService,
    private readonly angularBuilder: AngularBuilderService,
    private readonly flutterBuilder: FlutterBuilderService,
    private readonly javaBuilder: JavaBuilderService,
    private readonly buildSync: BuildSyncService,
    private readonly github: GitHubService,
    private readonly i18n: I18nService,
    private readonly alertEmail: AlertEmailService,
  ) {}

  private async notifyExecutablePrComment(build: BuildEntity) {
    if (!build.repo || build.prNumber == null) {
      return;
    }

    if (
      build.repo.type !== RepoType.TYPESCRIPT &&
      build.repo.type !== RepoType.ANGULAR &&
      build.repo.type !== RepoType.JAVA
    ) {
      return;
    }

    const body =
      build.status === BuildStatus.SUCCESS
        ? [
            `✅ Build #${build.id} concluido com sucesso.`,
            `- Repo: ${build.repo.owner}/${build.repo.name}`,
            `- Branch: ${build.ref}`,
            `- Download: ${this.resolveExecutableDownloadUrl(build.artifactPath ?? null) ?? build.artifactPath ?? '(nao encontrado)'}`,
          ].join('\n')
        : [
            `❌ Build #${build.id} falhou.`,
            `- Repo: ${build.repo.owner}/${build.repo.name}`,
            `- Branch: ${build.ref}`,
            '- Erro (resumo):',
            String(build.log ?? '')
              .split('\n')
              .filter((line) => /ERROR|erro|failed|falha/i.test(line))
              .slice(-6)
              .join('\n')
              .slice(0, 1000) || '(sem detalhes)',
          ].join('\n');

    try {
      await this.github.postPullRequestComment({
        owner: build.repo.owner,
        repo: build.repo.name,
        prNumber: build.prNumber,
        body,
      });
      this.logger.log(
        `Executable PR comment posted buildId=${build.id} repo=${build.repo.owner}/${build.repo.name} pr=${build.prNumber}`,
      );
    } catch (err: any) {
      this.logger.warn(
        `Executable PR comment failed buildId=${build.id} repo=${build.repo.owner}/${build.repo.name} pr=${build.prNumber}: ${err?.message ?? String(err)}`,
      );
    }
  }

  private async createGitHubCheckRun(build: BuildEntity) {
    if (!build.repo) {
      return;
    }

    try {
      const checkRunName = `Build: ${build.repo.owner}/${build.repo.name}`;
      const result = await this.github.createCheckRun({
        owner: build.repo.owner,
        repo: build.repo.name,
        name: checkRunName,
        head_sha: build.commitSha ?? '',
        status: 'in_progress',
      });

      if (result && result.id) {
        build.githubCheckRunId = result.id;
        await this.buildRepository.save(build);
        this.logger.log(
          `GitHub check run created buildId=${build.id} checkRunId=${result.id}`,
        );
      }
    } catch (err: any) {
      this.logger.warn(
        `GitHub check run creation failed buildId=${build.id}: ${err?.message ?? String(err)}`,
      );
    }
  }

  private async updateGitHubCheckRun(build: BuildEntity) {
    if (!build.repo || !build.githubCheckRunId) {
      return;
    }

    try {
      const status = 'completed';
      const conclusion =
        build.status === BuildStatus.SUCCESS ? 'success' : 'failure';

      const output: { title: string; summary: string; text?: string } = {
        title: `Build ${conclusion.toUpperCase()}`,
        summary: '',
      };

      if (build.status === BuildStatus.SUCCESS) {
        output.summary = `✅ Build completed successfully`;
        if (build.artifactPath) {
          output.summary += `\n\nArtifact: ${build.artifactPath}`;
        }
      } else {
        const errorLines = (build.log ?? '')
          .split('\n')
          .filter((line) => /ERROR|erro|failed|falha/i.test(line))
          .slice(-5)
          .join('\n')
          .slice(0, 800);

        output.summary = `❌ Build failed${errorLines ? '\n\n' + errorLines : ''}`;
      }

      await this.github.updateCheckRun({
        owner: build.repo.owner,
        repo: build.repo.name,
        check_run_id: build.githubCheckRunId,
        status,
        conclusion: conclusion as 'success' | 'failure',
        output,
      });

      this.logger.log(
        `GitHub check run updated buildId=${build.id} checkRunId=${build.githubCheckRunId} status=${conclusion}`,
      );
    } catch (err: any) {
      this.logger.warn(
        `GitHub check run update failed buildId=${build.id}: ${err?.message ?? String(err)}`,
      );
    }
  }

  onModuleInit() {
    const intervalMs = Number(process.env.POLL_INTERVAL_MS ?? 3000);
    const syncOnStart =
      String(process.env.SYNC_ON_START ?? 'true').toLowerCase() !== 'false';
    const syncIntervalMs = Number(process.env.SYNC_INTERVAL_MS ?? 86400000);
    const worktreeCleanupIntervalMs = Number(
      process.env.WORKTREE_CLEANUP_INTERVAL_MS ?? 3600000,
    );

    this.logger.log(this.i18n.t('runner.started'));
    this.logger.log(this.i18n.t('runner.polling_interval', { interval: intervalMs }));

    this.interval = setInterval(() => {
      this.processNextBuild().catch((err) => this.logger.error(err));
    }, intervalMs);

    if (syncOnStart) {
      if (!process.env.GITHUB_TOKEN) {
        this.logger.error(
          this.i18n.t('runner.sync_start_token_missing'),
        );
      } else {
        this.logger.log(this.i18n.t('runner.sync_start_enabled'));
      }
      this.runSync({ ignoreCooldown: true }).catch((err) =>
        this.logger.error(err),
      );
    }

    this.syncInterval = setInterval(() => {
      this.runSync().catch((err) => this.logger.error(err));
    }, syncIntervalMs);

    this.logger.log(
      this.i18n.t('runner.worktree_cleanup_interval', {
        interval: worktreeCleanupIntervalMs,
      }),
    );
    this.worktreeCleanupInterval = setInterval(() => {
      this.runGlobalWorktreeCleanup().catch((err) => this.logger.error(err));
    }, worktreeCleanupIntervalMs);
  }

  private async runGlobalWorktreeCleanup() {
    this.logger.log(this.i18n.t('runner.worktree_cleanup_started'));
    try {
      const result = await this.buildPreparation.cleanupStaleWorktreesGlobal();
      this.logger.log(
        this.i18n.t('runner.worktree_cleanup_finished', {
          scanned: result.scanned,
          removed: result.removed,
          locked: result.locked,
        }),
      );
    } catch (err: any) {
      this.logger.error(
        this.i18n.t('runner.worktree_cleanup_failed', {
          error: err?.message ?? String(err),
        }),
      );
    }
  }

  private async runSync(options?: { ignoreCooldown?: boolean }) {
    if (this.syncRunning) return;
    this.syncRunning = true;
    try {
      await this.buildSync.syncAll(options);
    } finally {
      this.syncRunning = false;
    }
  }

  async processNextBuild() {
    if (this.buildProcessing) return;

    const build = await this.buildRepository.findOne({
      where: { status: BuildStatus.QUEUED },
      order: { createdAt: 'ASC' },
      relations: ['repo'],
    });

    if (!build) return;

    await this.processBuild(build);
  }

  async processBuildById(buildId: number) {
    if (!Number.isFinite(buildId)) {
      return { ok: false, message: this.i18n.t('sync.build_id_invalid') };
    }

    if (this.buildProcessing) {
      return { ok: false, message: this.i18n.t('sync.runner_busy') };
    }

    const build = await this.buildRepository.findOne({
      where: { id: buildId },
      relations: ['repo'],
    });

    if (!build) {
      return { ok: false, message: this.i18n.t('sync.build_not_found') };
    }

    if (build.status === BuildStatus.RUNNING) {
      return { ok: false, message: this.i18n.t('sync.build_already_running') };
    }

    if (build.status !== BuildStatus.QUEUED) {
      build.status = BuildStatus.QUEUED;
      await this.buildRepository.save(build);
    }

    await this.processBuild(build);
    return { ok: true, buildId: build.id };
  }

  private async processBuild(build: BuildEntity) {
    this.buildProcessing = true;

    try {

      this.logger.log(this.i18n.t('runner.build_selected', { buildId: build.id }));

      build.status = BuildStatus.RUNNING;
      await this.buildRepository.save(build);

      this.logger.log(this.i18n.t('runner.build_marked_running', { buildId: build.id }));

      // Create GitHub check run to show build status
      await this.createGitHubCheckRun(build);

      const repo = build.repo;
      if (!repo) {
        this.logger.error(
          this.i18n.t('runner.build_repo_missing', { buildId: build.id }),
        );
        build.status = BuildStatus.FAILED;
        build.log = `${build.log ?? ''}\n${this.i18n.t('runner.build_repo_relation_missing')}`;
        await this.buildRepository.save(build);
        return;
      }

      const logger = new BuildLogger(
        build.id,
        this.buildRepository,
        build.prNumber,
        build.ref,
        this.logger,
        repo.owner,
        repo.name,
      );
      const ref =
        build.trigger === BuildTrigger.MANUAL
          ? repo.defaultBranch
          : (build.commitSha ?? repo.defaultBranch);
      let prepared: {
        repoDir: string;
        baseDir: string;
        worktreeDir: string;
        cloneOutput: any;
        fetchRes: any;
        worktreeRes: { success: boolean; stdout: string; stderr: string };
        worktreeFallbackRes: {
          success: boolean;
          stdout: string;
          stderr: string;
        } | null;
      } | null = null;

      let publicationSummary: {
        taskNotificationSent: boolean;
        taskNotificationSkippedReason: string | null;
        taskNotificationError: string | null;
        distributionType: string | null;
        dryRun: boolean;
      } | null = null;

      try {
      await logger.log(
        this.i18n.t('runner.searching_repo', {
          owner: repo.owner,
          name: repo.name,
        }),
      );
      prepared = await this.buildPreparation.prepare(repo, ref, build.id);
      if (prepared.cloneOutput) {
        await logger.log(
          `--- git clone output ---\n${JSON.stringify(prepared.cloneOutput, null, 2)}`,
        );
      } else if (prepared.fetchRes) {
        await logger.log(
          `--- git fetch output ---\n${JSON.stringify(prepared.fetchRes, null, 2)}`,
        );
      }

      if (!prepared.worktreeRes.success) {
        await logger.log(
          `--- git worktree failed ---\n${prepared.worktreeRes.stderr}`,
        );
        await this.buildRepository.update(build.id, {
          status: BuildStatus.FAILED,
        });
        this.logger.error(
          this.i18n.t('runner.failed_worktree', { buildId: build.id }),
        );
        return;
      }

      if (
        prepared.worktreeFallbackRes &&
        prepared.worktreeFallbackRes.success
      ) {
        await logger.log(
          `--- git worktree fallback output ---\n${prepared.worktreeFallbackRes.stdout}${prepared.worktreeFallbackRes.stderr}`,
        );
      } else {
        await logger.log(
          `--- git worktree output ---\n${prepared.worktreeRes.stdout}${prepared.worktreeRes.stderr}`,
        );
      }

      await logger.log(this.i18n.t('runner.repo_ready', { repoDir: prepared.repoDir }));

      this.logger.log(
        this.i18n.t('runner.repo_ready_internal', {
          buildId: build.id,
          repoDir: prepared.repoDir,
        }),
      );
      await logger.log(this.i18n.t('runner.pipeline_start'));
      const repoType = repo.type ?? RepoType.TYPESCRIPT;
      if (repoType === RepoType.ANGULAR) {
        await this.angularBuilder.build(build, prepared.repoDir, repo.owner, repo.name);
      } else if (repoType === RepoType.FLUTTER) {
        await this.flutterBuilder.build(build, prepared.repoDir, repo.owner, repo.name);

        const updatedBuild = await this.buildRepository.findOne({
          where: { id: build.id },
        });
        if (updatedBuild?.status === BuildStatus.SUCCESS) {
          try {
            publicationSummary =
              await this.autoCreateAndExecutePublication(updatedBuild);
          } catch (publicationErr: any) {
            await logger.error(
              this.i18n.t('runner.publication_auto_failed', {
                buildId: build.id,
                error: publicationErr?.message ?? String(publicationErr),
              }),
            );
          }
        }
      } else if (repoType === RepoType.JAVA) {
        await this.javaBuilder.build(build, prepared.repoDir, repo.owner, repo.name);
      } else if (repoType === RepoType.TYPESCRIPT) {
        await this.nodeBuilder.build(build, prepared.repoDir, repo.owner, repo.name);
      } else {
        await logger.error(
          this.i18n.t('runner.unsupported_repo_type', {
            type: repoType,
          }),
        );
        await this.buildRepository.update(build.id, {
          status: BuildStatus.FAILED,
        });
      }
      } catch (err: any) {
      const message = err?.message ?? String(err);
      await logger.error(this.i18n.t('runner.error_block', { message }));
      await this.buildRepository.update(build.id, {
        status: BuildStatus.FAILED,
      });
      this.logger.error(this.i18n.t('runner.failed', { buildId: build.id, message }));
      } finally {
        if (prepared?.baseDir && prepared?.worktreeDir) {
          if (this.shouldKeepWorktreeForDebug()) {
            await logger.log(
              this.i18n.t('runner.worktree_keep_debug_enabled', {
                worktreeDir: prepared.worktreeDir,
              }),
            );
            return;
          }

          try {
            await this.buildPreparation.cleanupWorktree(
              prepared.baseDir,
              prepared.worktreeDir,
            );
            await logger.log(
              this.i18n.t('runner.worktree_removed', {
                worktreeDir: prepared.worktreeDir,
              }),
            );
          } catch (err: any) {
            await logger.error(
              this.i18n.t('runner.worktree_remove_failed', {
                error: err?.message ?? String(err),
              }),
            );
          }
        }
      }
      // Send build result email
      const finalBuild = await this.buildRepository.findOne({
        where: { id: build.id },
        relations: ['repo'],
      });
      if (finalBuild?.repo) {
        const buildStartedAt = finalBuild.createdAt instanceof Date ? finalBuild.createdAt.getTime() : new Date(finalBuild.createdAt).getTime();
        const duration = Date.now() - buildStartedAt;
        if (finalBuild.status === BuildStatus.SUCCESS) {
          const storeUrl =
            finalBuild.repo.type === RepoType.FLUTTER
              ? this.resolveFlutterStoreUrl(finalBuild)
              : null;

          // Avisa se publicou na loja mas NAO conseguiu notificar o atendimento.
          const warnings: string[] = [];
          if (
            publicationSummary &&
            !publicationSummary.dryRun &&
            !publicationSummary.taskNotificationSent
          ) {
            const reason =
              publicationSummary.taskNotificationSkippedReason ||
              publicationSummary.taskNotificationError;
            if (reason) {
              warnings.push(
                `Publicado na loja, mas o ATENDIMENTO nao foi notificado. Motivo: ${reason}.`,
              );
            }
          }

          await this.alertEmail.sendBuildAlert({
            buildId: finalBuild.id,
            repoOwner: finalBuild.repo.owner,
            repoName: finalBuild.repo.name,
            branch: finalBuild.ref,
            status: 'SUCCESS',
            duration,
            artifactPath: finalBuild.artifactPath ?? undefined,
            storeUrl: storeUrl ?? undefined,
            warnings,
          });
        } else if (finalBuild.status === BuildStatus.FAILED) {
          const errorLog = finalBuild.log
            ?.split('\n')
            .filter((line) => line.includes('ERROR') || line.includes('erro') || line.includes('failed') || line.includes('Falha'))
            .join('\n')
            .slice(0, 1000) || 'Sem detalhes de erro disponível';
          await this.alertEmail.sendBuildAlert({
            buildId: finalBuild.id,
            repoOwner: finalBuild.repo.owner,
            repoName: finalBuild.repo.name,
            branch: finalBuild.ref,
            status: 'FAILED',
            log: errorLog,
            duration,
          });
        }

        // Update GitHub check run with final status
        await this.updateGitHubCheckRun(finalBuild);

        await this.notifyExecutableTaskStatus(finalBuild);
        await this.notifyExecutablePrComment(finalBuild);
      }
    } finally {
      this.buildProcessing = false;
    }
  }
}
