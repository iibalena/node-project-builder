import { ReleaseTask } from '../db/entities/publication.entity';

// Numero da tarefa em cascata: titulo do PR primeiro (padrao "5890 - Titulo"),
// depois prefixo da branch ("5890_filial_os"). A convencao nem sempre e seguida
// nos dois lugares, por isso a cascata; quando falha nos dois fica null e o PR
// sozinho identifica a entrega.
export function extractTaskNumber(title: string, branch: string | null) {
  const fromTitle = title.match(/^\s*#?(\d{3,6})\b/);
  if (fromTitle) return fromTitle[1];

  const fromBranch = branch?.match(/^(\d{3,6})[_-]/);
  if (fromBranch) return fromBranch[1];

  return null;
}

// Le os PRs entregues num intervalo de commits. Aceita os dois formatos de
// merge do GitHub (merge commit e squash).
export function parseTasksFromCommits(messages: string[]): ReleaseTask[] {
  const byPr = new Map<number, ReleaseTask>();

  for (const message of messages) {
    const lines = message.split('\n');
    const first = lines[0]?.trim() ?? '';

    let prNumber: number | null = null;
    let branch: string | null = null;
    let title = '';

    const mergeMatch = first.match(
      /^Merge pull request #(\d+) from [^\s/]+\/(\S+)/,
    );
    if (mergeMatch) {
      prNumber = Number(mergeMatch[1]);
      branch = mergeMatch[2];
      title =
        lines
          .slice(1)
          .map((l) => l.trim())
          .find((l) => l.length > 0) ?? branch;
    } else {
      const squashMatch = first.match(/^(.+)\s\(#(\d+)\)$/);
      if (squashMatch) {
        title = squashMatch[1].trim();
        prNumber = Number(squashMatch[2]);
      }
    }

    if (prNumber == null || byPr.has(prNumber)) continue;

    byPr.set(prNumber, {
      task: extractTaskNumber(title, branch),
      prNumber,
      title,
      issueUrl: null,
    });
  }

  return [...byPr.values()];
}
