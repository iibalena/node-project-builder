import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RepoEntity } from '../../../shared/src/db/entities/repo.entity';
import { RepoType } from '../../../shared/src/db/entities/repo-type.enum';
import { GooglePlayPublisherService } from '../publications/google-play-publisher.service';
import { CreateReleaseDto } from './dto/create-release.dto';
import { ReleaseNotesAiService } from './release-notes-ai.service';
import { parseTasksFromCommits } from '../../../shared/src/releases/pr-tasks';

@Injectable()
export class ReleasesService {
  private readonly logger = new Logger(ReleasesService.name);

  constructor(
    @InjectRepository(RepoEntity)
    private readonly repoRepository: Repository<RepoEntity>,
    private readonly googlePlayPublisher: GooglePlayPublisherService,
    private readonly releaseNotesAi: ReleaseNotesAiService,
  ) {}

  private ghToken() {
    const token = String(process.env.GITHUB_TOKEN ?? '').trim();
    if (!token) throw new BadRequestException('GITHUB_TOKEN nao configurado');
    return token;
  }

  private ghHeaders(extra?: Record<string, string>) {
    return {
      Authorization: `Bearer ${this.ghToken()}`,
      'User-Agent': 'node-project-builder',
      Accept: 'application/vnd.github+json',
      ...(extra ?? {}),
    };
  }

  private async ghGetFile(repoFull: string, path: string, ref: string) {
    const res = await fetch(
      `https://api.github.com/repos/${repoFull}/contents/${path}?ref=${encodeURIComponent(ref)}`,
      { headers: this.ghHeaders() },
    );
    if (!res.ok) {
      throw new BadRequestException(
        `GitHub GET ${path} falhou: ${res.status}`,
      );
    }
    const j: any = await res.json();
    return {
      content: Buffer.from(j.content, 'base64').toString('utf8'),
      sha: j.sha as string,
    };
  }

  private async ghPutFile(
    repoFull: string,
    path: string,
    content: string,
    sha: string,
    message: string,
    branch: string,
  ) {
    const res = await fetch(
      `https://api.github.com/repos/${repoFull}/contents/${path}`,
      {
        method: 'PUT',
        headers: this.ghHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          message,
          content: Buffer.from(content).toString('base64'),
          sha,
          branch,
        }),
      },
    );
    if (!res.ok) {
      throw new BadRequestException(
        `GitHub PUT ${path} falhou: ${res.status} ${await res.text()}`,
      );
    }
    const j: any = await res.json();
    return j.commit?.sha as string;
  }

  private async ghHeadSha(
    repoFull: string,
    branch: string,
  ): Promise<string | null> {
    const res = await fetch(
      `https://api.github.com/repos/${repoFull}/commits/${encodeURIComponent(branch)}`,
      { headers: this.ghHeaders() },
    );
    if (!res.ok) return null;
    const j: any = await res.json();
    return (j.sha as string) ?? null;
  }

  // Evita race: espera o head do branch refletir o commit do bump antes de
  // mandar o runner buildar (a API de contents pode demorar a propagar).
  private async waitForHead(repoFull: string, branch: string, sha: string) {
    for (let i = 0; i < 15; i++) {
      if ((await this.ghHeadSha(repoFull, branch)) === sha) return;
      await new Promise((r) => setTimeout(r, 1000));
    }
    this.logger.warn(
      `Head de ${repoFull}/${branch} nao refletiu ${sha} apos espera`,
    );
  }

  private async ghCommits(repoFull: string, branch: string) {
    const res = await fetch(
      `https://api.github.com/repos/${repoFull}/commits?sha=${encodeURIComponent(branch)}&per_page=30`,
      { headers: this.ghHeaders() },
    );
    if (!res.ok) return [] as any[];
    return (await res.json()) as any[];
  }

  private serviceAccountPath() {
    return String(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON ?? '').trim();
  }

  private runnerUrl() {
    return String(process.env.RUNNER_URL ?? 'http://localhost:3002').replace(
      /\/$/,
      '',
    );
  }

  private bumpPatch(versionName: string): string {
    const m = versionName.match(/^(\d+)\.(\d+)\.(\d+)$/);
    if (!m) return versionName;
    return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
  }

  // Nome que o usuario ve no celular; cai no nome do repo se nao achar.
  private async appDisplayName(repo: RepoEntity, branch: string) {
    try {
      const manifest = await this.ghGetFile(
        `${repo.owner}/${repo.name}`,
        'android/app/src/main/AndroidManifest.xml',
        branch,
      );
      return (
        manifest.content.match(/android:label="([^"]+)"/)?.[1]?.trim() ||
        repo.name
      );
    } catch {
      return repo.name;
    }
  }

  private async notesFromAi(
    repo: RepoEntity,
    commits: any[],
  ): Promise<string | null> {
    if (!this.releaseNotesAi.isEnabled()) return null;

    const messages = commits.map((c) => String(c.commit?.message ?? ''));
    const tasks = parseTasksFromCommits(messages);

    // Mesma regra do notesFromCommits: parar na release anterior.
    const subjects: string[] = [];
    for (const message of messages) {
      const subject = message.split('\n')[0].trim();
      if (!subject) continue;
      if (/^chore\(release\)/i.test(subject)) break;
      if (/^Merge (pull request|branch|remote-tracking)/i.test(subject)) continue;
      subjects.push(subject);
    }

    return this.releaseNotesAi.generate({
      appName: await this.appDisplayName(repo, repo.defaultBranch || 'master'),
      tasks,
      commitSubjects: subjects,
    });
  }

  private notesFromCommits(commits: any[]): string {
    const items: string[] = [];
    for (const c of commits) {
      const subject = String(c.commit?.message ?? '').split('\n')[0].trim();
      if (!subject) continue;
      if (/^chore\(release\)/i.test(subject)) break; // parou na release anterior
      if (/^Merge (pull request|branch|remote-tracking)/i.test(subject)) continue;
      items.push(`- ${subject}`);
      if (items.length >= 15) break;
    }
    if (!items.length) return 'Melhorias e correcoes gerais.';
    return ['Novidades desta versao:', ...items].join('\n');
  }

  async create(dto: CreateReleaseDto) {
    const repo = await this.repoRepository.findOne({
      where: { id: dto.repoId, isActive: true },
    });
    if (!repo) {
      throw new NotFoundException('Repositorio nao encontrado ou inativo');
    }
    if (repo.type !== RepoType.FLUTTER) {
      throw new BadRequestException(
        'Release automatico so suporta apps Flutter por enquanto',
      );
    }

    const repoFull = `${repo.owner}/${repo.name}`;
    const branch = repo.defaultBranch || 'master';

    // 1) pubspec atual (version: X.Y.Z+B)
    const pubspec = await this.ghGetFile(repoFull, 'pubspec.yaml', branch);
    const cur = pubspec.content.match(/^version:\s*([^\s+]+)\+(\d+)\s*$/m);
    if (!cur) {
      throw new BadRequestException(
        'Nao consegui ler "version: X.Y.Z+B" do pubspec.yaml',
      );
    }
    const curName = cur[1];
    const curCode = Number(cur[2]);

    // 2) versao alvo (payload ou auto-bump)
    let newName: string;
    let newCode: number;
    if (dto.version) {
      const vm = dto.version.match(/^([^\s+]+)\+(\d+)$/);
      if (!vm) {
        throw new BadRequestException(
          'version deve ser no formato "1.0.7+1214"',
        );
      }
      newName = vm[1];
      newCode = Number(vm[2]);
    } else {
      let highest = curCode;
      const sa = this.serviceAccountPath();
      if (sa && repo.androidAppId) {
        try {
          highest = Math.max(
            highest,
            await this.googlePlayPublisher.getHighestVersionCode(
              sa,
              repo.androidAppId,
            ),
          );
        } catch (e: any) {
          this.logger.warn(
            `getHighestVersionCode falhou (${repo.androidAppId}): ${e?.message ?? e}`,
          );
        }
      }
      newCode = highest + 1;
      newName = this.bumpPatch(curName);
    }
    const newVersion = `${newName}+${newCode}`;

    // 3) release notes: payload tem precedencia; senao a IA escreve para o
    // usuario final; sem chave ou em caso de erro, cai nos commits.
    let releaseNotes = dto.releaseNotes?.trim();
    if (!releaseNotes) {
      const commits = await this.ghCommits(repoFull, branch);
      releaseNotes =
        (await this.notesFromAi(repo, commits)) ?? this.notesFromCommits(commits);
    }

    // 4) bump + commit no branch default
    let bumpSha: string | null = null;
    if (newVersion !== `${curName}+${curCode}`) {
      const newContent = pubspec.content.replace(
        /^version:\s*[^\s+]+\+\d+\s*$/m,
        `version: ${newVersion}`,
      );
      bumpSha = await this.ghPutFile(
        repoFull,
        'pubspec.yaml',
        newContent,
        pubspec.sha,
        `chore(release): bump para ${newVersion}`,
        branch,
      );
      this.logger.log(
        `Release ${repoFull}: ${curName}+${curCode} -> ${newVersion} (target=${dto.target})`,
      );
      // Garante que o runner vera o commit do bump (evita buildar o commit antigo).
      if (bumpSha) await this.waitForHead(repoFull, branch, bumpSha);
    }

    // 5) dispara o build de release no runner (build master -> publica na track)
    const res = await fetch(`${this.runnerUrl()}/sync/now`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repoId: repo.id,
        ref: branch,
        force: true,
        releaseTarget: dto.target,
        releaseNotes,
        // SHA exato do commit do bump: a runner builda ele diretamente em vez de
        // reresolver o head pela REST (que pode atrasar e apontar pro commit antigo).
        expectedSha: bumpSha ?? undefined,
      }),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok || !data?.enqueued) {
      throw new BadRequestException(
        `Falha ao enfileirar build de release: ${JSON.stringify(data)}`,
      );
    }

    return {
      ok: true,
      repo: repoFull,
      target: dto.target,
      version: newVersion,
      versionCode: newCode,
      buildRef: data.ref,
      sha: data.sha,
      releaseNotes,
      message:
        'Release enfileirado: build do master + publicacao na track. Acompanhe pelo build/e-mail.',
    };
  }
}
