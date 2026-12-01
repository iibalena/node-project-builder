import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { BuildEntity, BuildStatus } from '../../shared/src/db/entities/build.entity';
import { BuildLogger } from './build-logger';
import { exec as _exec } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import { I18nService } from '../../shared/src/i18n/i18n.service';
import { setupNpmAuthEnv } from './npm-auth.util';
import { ensureNodeVersion } from './node-version.util';

const exec = promisify(_exec);

@Injectable()
export class NodeBuilderService {
  private readonly logger = new Logger(NodeBuilderService.name);

  constructor(
    @InjectRepository(BuildEntity)
    private readonly buildRepository: Repository<BuildEntity>,
    private readonly i18n: I18nService,
  ) {}

  private parseOutputFromScript(script: string): string | null {
    const quoted = script.match(/(?:--output|-o)\s+["']([^"']+\.exe)["']/i);
    if (quoted?.[1]) return quoted[1];

    const plain = script.match(/(?:--output|-o)\s+([^\s"']+\.exe)/i);
    if (plain?.[1]) return plain[1];

    return null;
  }

  private parseOutputFromCompileJs(content: string, pkg: any): string | null {
    const literal = content.match(/\boutput\s*:\s*['"]([^'"]+\.exe)['"]/i);
    if (literal?.[1]) return literal[1];

    // output: VARIAVEL  (const/let/var VARIAVEL = '...exe' definida no próprio arquivo)
    const ident = content.match(/\boutput\s*:\s*([A-Za-z_$][\w$]*)\s*[,}\n\r]/);
    if (ident?.[1]) {
      const name = ident[1].replace(/\$/g, '\\$');
      const def = content.match(
        new RegExp(
          String.raw`\b(?:const|let|var)\s+` +
            name +
            String.raw`\s*=\s*['"` + '`' + String.raw`]([^'"` + '`' + String.raw`]+\.exe)['"` + '`]',
          'i',
        ),
      );
      if (def?.[1]) return def[1];
    }

    const appName = String(pkg?.name ?? '').trim();
    if (appName) {
      const concat = content.match(
        /\boutput\s*:\s*['"]([^'"]*)['"]\s*\+\s*appName\s*\+\s*['"]([^'"]*\.exe)['"]/i,
      );
      if (concat?.[1] !== undefined && concat?.[2] !== undefined) {
        return `${concat[1]}${appName}${concat[2]}`;
      }

      const tpl = content.match(/\boutput\s*:\s*`([^`]*\$\{\s*appName\s*\}[^`]*)`/i);
      if (tpl?.[1]) {
        return tpl[1].replace(/\$\{\s*appName\s*\}/g, appName);
      }
    }

    return null;
  }

  private async findConfiguredExePath(repoDir: string, pkg: any): Promise<string | null> {
    const candidates: string[] = [];

    const nexeOutput = pkg?.config?.nexe?.output;
    if (typeof nexeOutput === 'string' && nexeOutput.trim().toLowerCase().endsWith('.exe')) {
      candidates.push(path.resolve(repoDir, nexeOutput.trim()));
    }

    const scripts = pkg?.scripts ?? {};
    const scriptName = scripts['nexe:win'] ? 'nexe:win' : scripts['nexe'] ? 'nexe' : null;
    if (scriptName) {
      const scriptValue = String(scripts[scriptName] ?? '');
      const outputFromScript = this.parseOutputFromScript(scriptValue);
      if (outputFromScript) {
        candidates.push(path.resolve(repoDir, outputFromScript));
      }
    }

    const compileScript = path.join(repoDir, 'scripts', 'compile.js');
    const hasCompileScript = await fs.promises
      .access(compileScript)
      .then(() => true)
      .catch(() => false);

    if (hasCompileScript) {
      const compileContent = await fs.promises.readFile(compileScript, 'utf8');
      const outputFromCompile = this.parseOutputFromCompileJs(compileContent, pkg);
      if (outputFromCompile) {
        candidates.push(path.resolve(repoDir, outputFromCompile));
      }
    }

    for (const exePath of candidates) {
      const exists = await fs.promises
        .access(exePath)
        .then(() => true)
        .catch(() => false);
      if (exists) return exePath;
    }

    return null;
  }

  private getExecutablesDir() {
    return process.env.EXECUTABLES_DIR ?? '';
  }

  private getMasterExecutablesDir() {
    return process.env.MASTER_EXECUTABLES_DIR ?? '';
  }

  private sanitizeSegment(value: string) {
    return value.replace(/[\\/:*?"<>|]/g, '-').trim();
  }

  private escapeRegExp(value: string) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  private getVersionedExecutableName(
    exePath: string,
    version?: string,
  ): string {
    const currentName = path.basename(exePath);
    const ext = path.extname(currentName);
    const baseName = path.basename(currentName, ext);
    const cleanVersion = this.sanitizeSegment((version ?? '').trim());

    if (!cleanVersion) return currentName;

    const suffixRegex = new RegExp(`-${this.escapeRegExp(cleanVersion)}$`, 'i');
    if (suffixRegex.test(baseName)) {
      return `${baseName}${ext}`;
    }

    return `${baseName}-${cleanVersion}${ext}`;
  }

  private async removeDirIfExists(dir: string) {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }

  private getApiBaseUrl() {
    const raw = String(
      process.env.API_INTERNAL_URL ??
        process.env.API_URL ??
        `http://localhost:${process.env.API_PORT ?? 2999}`,
    ).trim();
    return raw.replace(/\/$/, '');
  }

  // Falha aqui nao pode derrubar o build: o artefato ja foi publicado.
  private async notifyArtifactRelease(
    buildId: number,
    version: string | undefined,
    artifactPath: string,
    logger: BuildLogger,
  ) {
    try {
      const res = await fetch(`${this.getApiBaseUrl()}/publications/artifact-release`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ buildId, version: version ?? null, artifactPath }),
      });
      const data: any = await res.json().catch(() => ({}));

      if (data?.skipped) {
        await logger.log(
          `Notificacao de versao ignorada: ${data.reason} (versao ${data.version ?? 'n/a'})`,
        );
      } else if (data?.notified) {
        await logger.log(
          `E-mail de nova versao enviado (versao ${data.version ?? 'n/a'}, ${(data.tasks ?? []).length} tarefa(s))`,
        );
      } else {
        await logger.log(
          `E-mail de nova versao nao enviado: ${data?.reason ?? `HTTP ${res.status}`}`,
        );
      }
    } catch (err: any) {
      await logger.log(
        `Falha ao notificar nova versao: ${err?.message ?? String(err)}`,
      );
    }
  }

  private async copyRootExampleFilesToDir(
    repoDir: string,
    targetDir: string,
    logger: BuildLogger,
  ) {
    const rootEntries = await fs.promises.readdir(repoDir, {
      withFileTypes: true,
    });
    const exampleFiles = rootEntries.filter(
      (entry) => entry.isFile() && /\.example$/i.test(entry.name),
    );

    if (exampleFiles.length === 0) {
      return;
    }

    await fs.promises.mkdir(targetDir, { recursive: true });

    let copied = 0;
    let skipped = 0;
    for (const file of exampleFiles) {
      const sourcePath = path.join(repoDir, file.name);
      // Remove o sufixo .example para gerar o arquivo real (ex.: .env.example -> .env).
      const destName = file.name.replace(/\.example$/i, '');
      const destinationPath = path.join(targetDir, destName);
      try {
        // COPYFILE_EXCL: nao sobrescreve se o arquivo real ja existir no destino.
        await fs.promises.copyFile(
          sourcePath,
          destinationPath,
          fs.constants.COPYFILE_EXCL,
        );
        copied++;
      } catch (err: any) {
        if (err?.code === 'EEXIST') {
          skipped++;
          await logger.log(
            `Mantido ${destName} ja existente em ${targetDir} (nao sobrescrito)`,
          );
        } else {
          throw err;
        }
      }
    }

    await logger.log(
      `Copiados ${copied} arquivo(s) *.example sem sufixo para ${targetDir}` +
        (skipped ? `; ${skipped} mantido(s) por ja existir(em)` : ''),
    );
  }

  // Exemplo de configuracao que nao pode morar no Git (tem valores de
  // ambiente): o operador deixa o arquivo numa pasta do servidor e aponta o
  // caminho no cadastro do repo (sampleEnvPath). Vai so no master, que e a
  // pasta de onde o suporte tira o pacote para instalar no cliente.
  private async copySampleEnvToDir(
    sampleEnvPath: string,
    targetDir: string,
    logger: BuildLogger,
  ) {
    const sourcePath = sampleEnvPath.trim();
    if (!sourcePath) return;

    const exists = await fs.promises
      .access(sourcePath)
      .then(() => true)
      .catch(() => false);

    if (!exists) {
      await logger.log(
        `Exemplo de configuracao nao encontrado em ${sourcePath}; nada copiado junto do executavel.`,
      );
      return;
    }

    const destName = path.basename(sourcePath);
    const destinationPath = path.join(targetDir, destName);

    await fs.promises.mkdir(targetDir, { recursive: true });
    try {
      // COPYFILE_EXCL: se alguem ja ajustou o arquivo no destino, mantem.
      await fs.promises.copyFile(
        sourcePath,
        destinationPath,
        fs.constants.COPYFILE_EXCL,
      );
      await logger.log(
        `Exemplo ${destName} copiado de ${sourcePath} para ${destinationPath}`,
      );
    } catch (err: any) {
      if (err?.code === 'EEXIST') {
        await logger.log(
          `Mantido ${destName} ja existente em ${targetDir} (nao sobrescrito)`,
        );
      } else {
        throw err;
      }
    }
  }

  private getInstallTimeoutMs() {
    const value = Number(process.env.INSTALL_TIMEOUT_MS ?? 300000);
    return Number.isFinite(value) ? value : 300000;
  }

  private getBuildTimeoutMs() {
    const value = Number(process.env.BUILD_TIMEOUT_MS ?? 600000);
    return Number.isFinite(value) ? value : 600000;
  }

  private getCompileTimeoutMs() {
    const value = Number(process.env.COMPILE_TIMEOUT_MS ?? 600000);
    return Number.isFinite(value) ? value : 600000;
  }

  private async removeDirWithRetry(dir: string, attempts = 3, delayMs = 300) {
    for (let i = 0; i < attempts; i += 1) {
      try {
        await this.removeDirIfExists(dir);
        return;
      } catch (err) {
        if (i === attempts - 1) throw err;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  async build(
    build: BuildEntity,
    repoDir: string,
    repoOwner?: string,
    repoName?: string,
  ) {
    const logger = new BuildLogger(
      build.id,
      this.buildRepository,
      build.prNumber,
      build.ref,
      this.logger,
      repoOwner,
      repoName,
    );
    let npmAuthCleanup: (() => Promise<void>) | null = null;

    try {
      await logger.log(
        this.i18n.t('builder.start', {
          id: build.id,
          trigger: build.trigger,
          ref: build.ref,
        }),
      );
      const packageJsonPath = path.join(repoDir, 'package.json');
      if (!fs.existsSync(packageJsonPath)) {
        await logger.log(
          this.i18n.t('builder.package_json_missing', { repoDir }),
        );
        await this.buildRepository.update(build.id, {
          status: BuildStatus.FAILED,
        });
        return;
      }

      const repoInfo = (build as any).repo;
      const usePnpm = fs.existsSync(path.join(repoDir, 'pnpm-lock.yaml'));
      let installCmd =
        repoInfo?.installCommand ?? (usePnpm ? 'pnpm install' : 'npm install');

      // respect legacy peer deps flag if set on repo and using npm
      const useLegacy = repoInfo?.useLegacyPeerDeps === true;
      if (useLegacy && installCmd.startsWith('npm')) {
        installCmd = `${installCmd} --legacy-peer-deps`;
      }
      const distDir = path.join(repoDir, 'dist');
      await logger.log(this.i18n.t('builder.clean_dist', { distDir }));
      await this.removeDirWithRetry(distDir);

      const npmAuth = await setupNpmAuthEnv({ repoInfo });
      npmAuthCleanup = npmAuth.cleanup;
      const runtimeEnv = await ensureNodeVersion(
        repoInfo?.nodeVersion,
        npmAuth.env,
        logger,
      );
      if (npmAuth.enabled) {
        await logger.log(
          `NPM auth enabled via ${npmAuth.tokenSource} for scopes: ${npmAuth.scopes.join(', ')}`,
        );
      }

      await logger.log(this.i18n.t('builder.install_running', { cmd: installCmd }));
      await exec(installCmd, {
        cwd: repoDir,
        env: runtimeEnv,
        maxBuffer: 10 * 1024 * 1024,
        timeout: this.getInstallTimeoutMs(),
      });
      await logger.log(this.i18n.t('builder.install_finished'));

      const buildCmd =
        repoInfo?.buildCommand ??
        (usePnpm ? 'pnpm run build' : 'npm run build');
      await logger.log(this.i18n.t('builder.build_running', { cmd: buildCmd }));
      await exec(buildCmd, {
        cwd: repoDir,
        env: runtimeEnv,
        maxBuffer: 20 * 1024 * 1024,
        timeout: this.getBuildTimeoutMs(),
      });
      await logger.log(this.i18n.t('builder.build_finished'));

      const compileScript = path.join(repoDir, 'scripts', 'compile.js');
      if (fs.existsSync(compileScript)) {
        await logger.log(this.i18n.t('builder.compile_running'));
        const compileResult = await exec(
          `node --unhandled-rejections=strict ${path.relative(repoDir, compileScript)}`,
          {
          cwd: repoDir,
          env: runtimeEnv,
          maxBuffer: 20 * 1024 * 1024,
          timeout: this.getCompileTimeoutMs(),
          },
        );
        const compileOut = `${compileResult.stdout ?? ''}${compileResult.stderr ?? ''}`.trim();
        if (compileOut) {
          await logger.log(`--- compile output ---\n${compileOut}`);
        }
        await logger.log(this.i18n.t('builder.compile_finished'));
      } else {
        await logger.log(this.i18n.t('builder.compile_missing'));
      }

      const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

      const hasNexe = pkg.scripts && (pkg.scripts['nexe:win'] || pkg.scripts['nexe']);
      if (hasNexe) {
        const scriptName = pkg.scripts['nexe:win'] ? 'nexe:win' : 'nexe';
        const nexeCmd = usePnpm ? `pnpm run ${scriptName}` : `npm run ${scriptName}`;
        await logger.log(this.i18n.t('builder.nexe_running', { scriptName, cmd: nexeCmd }));
        await exec(nexeCmd, {
          cwd: repoDir,
          env: runtimeEnv,
          maxBuffer: 50 * 1024 * 1024,
        });
        await logger.log(this.i18n.t('builder.nexe_finished', { scriptName }));
      } else {
        await logger.log(this.i18n.t('builder.nexe_missing'));
      }

      const exePath = await this.findConfiguredExePath(repoDir, pkg);
      if (!exePath) {
        throw new Error(this.i18n.t('builder.exe_config_not_found'));
      }

      await logger.log(this.i18n.t('builder.exe_selected', { exePath }));

      const repoName = this.sanitizeSegment(repoInfo?.name ?? 'unknown');
      const refSegment = build.prNumber
        ? String(build.prNumber)
        : this.sanitizeSegment(build.ref || 'master');
      const isMasterBuild = refSegment === 'master' && !build.prNumber;

      // Master segue o padrao pedido pelo suporte: uma pasta com o codigo da
      // versao e o exe com nome limpo dentro dela. PR/branch fica no formato
      // antigo (versao no nome, arquivo direto na pasta do PR): o painel do
      // atendimento lista a pasta do PR e passou a mostrar a pasta da versao
      // como se fosse um anexo, com a data da pasta no lugar da data do build.
      const versionSegment = this.sanitizeSegment(
        String(pkg.version ?? '').trim(),
      );
      const artifactFileName = isMasterBuild
        ? path.basename(exePath)
        : this.getVersionedExecutableName(exePath, pkg.version);
      const artifactsDir =
        process.env.ARTIFACTS_DIR ?? path.join(process.cwd(), 'artifacts');
      const stagingDir = path.join(artifactsDir, repoName, build.id.toString());
      const stagingPath = path.join(stagingDir, artifactFileName);

      await fs.promises.mkdir(stagingDir, { recursive: true });
      await fs.promises.copyFile(exePath, stagingPath);
      await logger.log(this.i18n.t('builder.artifact_staged', { stagingPath }));

      const masterExecutablesDir = this.getMasterExecutablesDir();
      const baseExecutablesDir = isMasterBuild
        ? masterExecutablesDir
        : this.getExecutablesDir();
      if (!baseExecutablesDir) {
        throw new Error(
          isMasterBuild
            ? 'MASTER_EXECUTABLES_DIR nao configurado: defina o diretorio de master (rede) para publicar o artefato.'
            : 'EXECUTABLES_DIR nao configurado: defina o diretorio de executaveis (rede) para publicar o artefato.',
        );
      }

      const finalDir = isMasterBuild
        ? path.join(baseExecutablesDir, repoName, versionSegment || 'unversioned')
        : path.join(baseExecutablesDir, repoName, refSegment);
      await fs.promises.mkdir(finalDir, { recursive: true });
      const finalPath = path.join(finalDir, artifactFileName);
      await fs.promises.copyFile(stagingPath, finalPath);
      await logger.log(this.i18n.t('builder.artifact_copied', { finalPath }));

      // Copia arquivos *.example (ex.: .env.example) junto do artefato em TODOS
      // os builds (PR e master). Em PR o .example pode ter mudado e e necessario
      // para testar o executavel; finalDir ja aponta para o destino correto de
      // cada caso (PR: EXECUTABLES_DIR/repo/ref, master:
      // MASTER_EXECUTABLES_DIR/repo/versao).
      await this.copyRootExampleFilesToDir(repoDir, finalDir, logger);

      // Exemplo vindo de fora do repo (ex.: .env), so no master.
      if (isMasterBuild && repoInfo?.sampleEnvPath) {
        await this.copySampleEnvToDir(repoInfo.sampleEnvPath, finalDir, logger);
      }

      await this.removeDirIfExists(stagingDir);
      await logger.log(this.i18n.t('builder.staging_cleaned', { stagingDir }));

      await this.buildRepository.update(build.id, {
        status: BuildStatus.SUCCESS,
        artifactPath: finalPath,
      });

      // Backend nao passa por loja: quem instala precisa saber que saiu versao
      // nova na pasta de rede. A API ignora quando a versao nao mudou.
      if (isMasterBuild) {
        await this.notifyArtifactRelease(build.id, pkg.version, finalPath, logger);
      }
    } catch (err: any) {
      const error = err?.message ?? String(err);
      await logger.error(this.i18n.t('builder.error', { error }));
      await this.buildRepository.update(build.id, {
        status: BuildStatus.FAILED,
      });
      this.logger.error(error);
    } finally {
      if (npmAuthCleanup) {
        await npmAuthCleanup();
      }
    }
  }
}
