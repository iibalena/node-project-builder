import { Injectable, Logger } from '@nestjs/common';
import https from 'node:https';
import dns from 'node:dns/promises';
import { I18nService } from '../../../shared/src/i18n/i18n.service';

@Injectable()
export class GitHubRepoService {
  private readonly logger = new Logger(GitHubRepoService.name);

  constructor(private readonly i18n: I18nService) {}

  private get token() {
    return process.env.GITHUB_TOKEN ?? '';
  }

  private getRetryAttempts() {
    const value = Number(process.env.GITHUB_REQUEST_RETRIES ?? 5);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 5;
  }

  private getRetryDelayMs() {
    const value = Number(process.env.GITHUB_RETRY_DELAY_MS ?? 5000);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 5000;
  }

  private async wait(ms: number) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async ensureGitHubReachable() {
    await dns.lookup('github.com');
  }

  private isRetryableNetworkError(error: unknown): boolean {
    const value = error as {
      code?: string;
      cause?: { code?: string };
      message?: string;
    };
    const code = value?.code ?? value?.cause?.code;
    const message = String(value?.message ?? '');

    const retryableCodes = new Set([
      'ENOTFOUND',
      'EAI_AGAIN',
      'ETIMEDOUT',
      'ECONNRESET',
      'ECONNREFUSED',
      'EHOSTUNREACH',
      'ENETUNREACH',
    ]);

    if (code && retryableCodes.has(code)) return true;

    return /getaddrinfo|ENOTFOUND|network|timeout|socket hang up/i.test(message);
  }

  private requestJsonOnce<T>(path: string, token: string): Promise<T> {
    const options = {
      hostname: 'api.github.com',
      method: 'GET',
      path,
      headers: {
        'User-Agent': 'node-project-builder',
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
    };

    return new Promise<T>((resolve, reject) => {
      const req = https.request(options, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d) => chunks.push(Buffer.from(d)));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(JSON.parse(body) as T);
            } catch (err) {
              reject(err);
            }
            return;
          }

          reject(
            new Error(
              this.i18n.t('github.api_error', {
                status: res.statusCode,
                body,
              }),
            ),
          );
        });
      });

      req.on('error', reject);
      req.end();
    });
  }

  private requestJson<T>(path: string): Promise<T> {
    const token = this.token;
    if (!token) {
      throw new Error(this.i18n.t('github.token_missing'));
    }

    const maxAttempts = this.getRetryAttempts();
    const retryDelayMs = this.getRetryDelayMs();

    const run = async () => {
      let lastError: unknown;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          await this.ensureGitHubReachable();
          return await this.requestJsonOnce<T>(path, token);
        } catch (error) {
          lastError = error;
          if (attempt >= maxAttempts || !this.isRetryableNetworkError(error)) {
            throw error;
          }

          this.logger.warn(
            this.i18n.t('github.request_retry', {
              attempt,
              max: maxAttempts,
              delay: Math.round(retryDelayMs / 1000),
              error: (error as any)?.message ?? String(error),
            }),
          );
          await this.wait(retryDelayMs);
        }
      }

      throw lastError;
    };

    return run();
  }

  async getRepoInfo(
    owner: string,
    repo: string,
  ): Promise<{ default_branch: string }> {
    const data = await this.requestJson<{ default_branch?: string }>(
      `/repos/${owner}/${repo}`,
    );
    return { default_branch: data?.default_branch ?? 'master' };
  }

  async postPrComment(
    owner: string,
    repo: string,
    prNumber: number,
    body: string,
  ): Promise<void> {
    const token = this.token;
    if (!token) {
      throw new Error(this.i18n.t('github.token_missing'));
    }

    const path = `/repos/${owner}/${repo}/issues/${prNumber}/comments`;
    const payload = JSON.stringify({ body });
    const options = {
      hostname: 'api.github.com',
      method: 'POST',
      path,
      headers: {
        'User-Agent': 'node-project-builder',
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    };

    await new Promise<void>((resolve, reject) => {
      const req = https.request(options, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d) => chunks.push(Buffer.from(d)));
        res.on('end', () => {
          const responseBody = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
            return;
          }
          reject(
            new Error(
              this.i18n.t('github.api_error', {
                status: res.statusCode,
                body: responseBody,
              }),
            ),
          );
        });
      });
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
  }

  // O compare devolve no maximo 250 commits por pagina; paginamos para nao
  // perder PRs em releases grandes (ja tivemos intervalo com 354 commits).
  async compareCommits(
    owner: string,
    repo: string,
    base: string,
    head: string,
  ): Promise<Array<{ sha: string; message: string }>> {
    const collected: Array<{ sha: string; message: string }> = [];

    for (let page = 1; page <= 4; page += 1) {
      const data = await this.requestJson<{
        commits?: Array<{ sha?: string; commit?: { message?: string } }>;
      }>(
        `/repos/${owner}/${repo}/compare/${base}...${head}?per_page=250&page=${page}`,
      );

      const commits = data?.commits ?? [];
      for (const c of commits) {
        collected.push({
          sha: String(c?.sha ?? ''),
          message: String(c?.commit?.message ?? ''),
        });
      }

      if (commits.length < 250) break;
    }

    return collected;
  }

  async getFileContent(
    owner: string,
    repo: string,
    path: string,
    ref: string,
  ): Promise<string | null> {
    try {
      const data = await this.requestJson<{ content?: string }>(
        `/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`,
      );
      if (!data?.content) return null;
      return Buffer.from(data.content, 'base64').toString('utf8');
    } catch {
      return null;
    }
  }

  async getPullRequest(
    owner: string,
    repo: string,
    prNumber: number,
  ): Promise<{ number: number; title: string; body: string }> {
    const data = await this.requestJson<{
      number?: number;
      title?: string;
      body?: string | null;
    }>(`/repos/${owner}/${repo}/pulls/${prNumber}`);

    return {
      number: Number(data?.number ?? prNumber),
      title: String(data?.title ?? ''),
      body: String(data?.body ?? ''),
    };
  }

  async getIssue(
    owner: string,
    repo: string,
    issueNumber: number,
  ): Promise<{ title: string; body: string; labels: string[] } | null> {
    try {
      const data = await this.requestJson<{
        title?: string;
        body?: string | null;
        labels?: Array<{ name?: string } | string>;
      }>(`/repos/${owner}/${repo}/issues/${issueNumber}`);

      return {
        title: String(data?.title ?? ''),
        body: String(data?.body ?? ''),
        labels: (data?.labels ?? [])
          .map((l) => (typeof l === 'string' ? l : String(l?.name ?? '')))
          .filter((l) => l.length > 0),
      };
    } catch {
      return null;
    }
  }
}
