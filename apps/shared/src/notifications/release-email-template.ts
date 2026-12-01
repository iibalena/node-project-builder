import {
  ChangeSummaryEntry,
  ReleaseTask,
} from '../db/entities/publication.entity';

export interface ReleaseEmailData {
  appName: string;
  repoFullName: string;
  version: string | null;
  versionCode: number | null;
  commitSha: string;
  releaseNotes: string | null;
  tasks: ReleaseTask[];
  storeUrl: string | null;
  publishedAt: Date;
  // 'backend' troca a loja pelo caminho de rede onde o executavel foi publicado.
  kind?: 'app' | 'backend';
  artifactPath?: string | null;
  // Explicacao por tarefa para o time interno; quando vazio cai na lista simples.
  changeSummary?: ChangeSummaryEntry[];
}

const COLORS = {
  ink: '#111827',
  body: '#374151',
  muted: '#6b7280',
  line: '#e5e7eb',
  surface: '#f9fafb',
  accent: '#15803d',
  accentSoft: '#dcfce7',
};

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Titulos de PR vem como "6111 - Nao salva anexo" ou "fix: remocao de caractere".
// Para o usuario final sobra so a descricao, com inicial maiuscula.
export function cleanTaskTitle(title: string) {
  let value = String(title ?? '').trim();
  value = value.replace(/^#?\d{3,6}\s*[-–:]?\s*/, '');
  value = value.replace(
    /^(feat|fix|chore|refactor|style|docs|test|perf|build|ci)(\([^)]*\))?\s*:\s*/i,
    '',
  );
  value = value.replace(/\s+/g, ' ').trim();
  if (!value) return title.trim();
  return value.charAt(0).toUpperCase() + value.slice(1);
}

// As notas vem como texto corrido: um cabecalho opcional e linhas "- item".
function renderNotes(notes: string | null) {
  const value = (notes ?? '').trim();
  if (!value) {
    return `<p style="margin:0;color:${COLORS.muted};font-size:14px;">Sem notas informadas.</p>`;
  }

  const items: string[] = [];
  const loose: string[] = [];

  for (const raw of value.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (/^novidades desta vers/i.test(line)) continue;
    if (line.startsWith('- ')) items.push(line.slice(2).trim());
    else loose.push(line);
  }

  const parts: string[] = [];

  if (loose.length) {
    parts.push(
      `<p style="margin:0 0 10px;color:${COLORS.body};font-size:14px;line-height:1.6;">${loose
        .map((l) => escapeHtml(l))
        .join('<br>')}</p>`,
    );
  }

  if (items.length) {
    const lis = items
      .map(
        (item) =>
          `<li style="margin:0 0 6px;color:${COLORS.body};font-size:14px;line-height:1.6;">${escapeHtml(item)}</li>`,
      )
      .join('');
    parts.push(`<ul style="margin:0;padding-left:20px;">${lis}</ul>`);
  }

  return parts.join('');
}

function renderTasks(tasks: ReleaseTask[], repoFullName: string) {
  if (!tasks.length) {
    return `<p style="margin:0;color:${COLORS.muted};font-size:14px;">Nenhuma tarefa identificada neste intervalo.</p>`;
  }

  const rows = tasks
    .map((t) => {
      const prUrl = `https://github.com/${repoFullName}/pull/${t.prNumber}`;
      const ref = t.task
        ? `Tarefa ${escapeHtml(t.task)} · PR #${t.prNumber}`
        : `PR #${t.prNumber}`;

      return `<tr>
  <td style="padding:12px 0;vertical-align:top;border-top:1px solid ${COLORS.line};">
    <div style="color:${COLORS.ink};font-size:15px;line-height:1.5;">${escapeHtml(cleanTaskTitle(t.title))}</div>
    <a href="${prUrl}" style="color:${COLORS.muted};font-size:12px;text-decoration:none;">${ref}</a>
  </td>
</tr>`;
    })
    .join('');

  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;">${rows}</table>`;
}

// Bloco detalhado: cada entrega com o que mudou e, quando se sabe, por que.
function renderChangeSummary(
  summary: ChangeSummaryEntry[],
  tasks: ReleaseTask[],
  repoFullName: string,
) {
  const taskByPr = new Map(tasks.map((t) => [t.prNumber, t]));

  return summary
    .map((entry) => {
      const task = taskByPr.get(entry.prNumber);
      const prUrl = `https://github.com/${repoFullName}/pull/${entry.prNumber}`;
      const ref = task?.task
        ? `Tarefa ${escapeHtml(task.task)} · PR #${entry.prNumber}`
        : `PR #${entry.prNumber}`;

      return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;margin-bottom:18px;">
  <tr><td style="padding:0 0 4px;color:${COLORS.ink};font-size:15px;font-weight:600;line-height:1.4;">${escapeHtml(entry.titulo)}</td></tr>
  <tr><td style="padding:0 0 6px;color:${COLORS.body};font-size:14px;line-height:1.6;">${escapeHtml(entry.descricao)}</td></tr>
  <tr><td><a href="${prUrl}" style="color:${COLORS.muted};font-size:12px;text-decoration:none;">${ref}</a></td></tr>
</table>`;
    })
    .join('');
}

function section(title: string, content: string) {
  return `<tr><td style="padding:22px 28px 0;">
  <div style="font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${COLORS.muted};margin-bottom:10px;">${title}</div>
  ${content}
</td></tr>`;
}

export function buildReleaseEmail(data: ReleaseEmailData): {
  subject: string;
  html: string;
} {
  const isBackend = data.kind === 'backend';
  const versionLabel =
    data.version ?? (data.versionCode != null ? `versionCode ${data.versionCode}` : 'nova versão');
  const subject = isBackend
    ? `${data.appName} ${versionLabel} disponível para instalação`
    : `${data.appName} ${versionLabel} publicado em produção`;
  const kicker = isBackend
    ? 'Nova versão disponível'
    : 'Nova versão em produção';

  const publishedLabel = data.publishedAt.toLocaleString('pt-BR');
  const taskCount = data.tasks.length;
  const summaryCount = data.changeSummary?.length ?? 0;

  // Caminho de rede nao vira link clicavel (clientes de e-mail bloqueiam file://),
  // entao vai como texto selecionavel.
  const destination = isBackend
    ? data.artifactPath
      ? `<tr><td style="padding:22px 28px 0;">
  <div style="font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${COLORS.muted};margin-bottom:8px;">Disponível em</div>
  <div style="background:${COLORS.surface};border:1px solid ${COLORS.line};border-radius:6px;padding:12px 14px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;color:${COLORS.ink};word-break:break-all;">${escapeHtml(data.artifactPath)}</div>
</td></tr>`
      : ''
    : data.storeUrl
      ? `<tr><td style="padding:22px 28px 0;">
  <a href="${data.storeUrl}" style="display:inline-block;background:${COLORS.accent};color:#ffffff;font-size:14px;font-weight:600;text-decoration:none;padding:11px 20px;border-radius:6px;">Abrir na Play Store</a>
</td></tr>`
      : '';

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<body style="margin:0;padding:24px 12px;background:${COLORS.surface};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;">
<tr><td align="center">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="640" style="width:640px;max-width:100%;border-collapse:collapse;background:#ffffff;border:1px solid ${COLORS.line};border-radius:10px;overflow:hidden;">

  <tr><td style="padding:26px 28px;background:${COLORS.ink};">
    <div style="color:#9ca3af;font-size:12px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;margin-bottom:6px;">${kicker}</div>
    <div style="color:#ffffff;font-size:22px;font-weight:700;line-height:1.3;">${escapeHtml(data.appName)}</div>
    <div style="color:#ffffff;font-size:15px;margin-top:6px;">
      <span style="background:rgba(255,255,255,.12);padding:4px 10px;border-radius:5px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;">${escapeHtml(versionLabel)}</span>
    </div>
  </td></tr>

  ${destination}

  ${section(
    `O que mudou nesta versão${taskCount ? ` (${taskCount})` : ''}`,
    summaryCount
      ? renderChangeSummary(data.changeSummary!, data.tasks, data.repoFullName)
      : taskCount
        ? renderTasks(data.tasks, data.repoFullName)
        : renderNotes(data.releaseNotes),
  )}

  <tr><td style="padding:24px 28px 26px;">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;border-top:1px solid ${COLORS.line};">
      <tr><td style="padding-top:16px;color:${COLORS.muted};font-size:12px;line-height:1.8;">
        Repositório: ${escapeHtml(data.repoFullName)}<br>
        Commit: <span style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;">${escapeHtml(data.commitSha.slice(0, 7))}</span>${
          data.versionCode != null ? ` &nbsp;·&nbsp; versionCode: ${data.versionCode}` : ''
        }<br>
        Publicado em: ${escapeHtml(publishedLabel)}
      </td></tr>
    </table>
  </td></tr>

</table>
<div style="color:${COLORS.muted};font-size:11px;margin-top:14px;">Enviado automaticamente pelo node-project-builder.</div>
</td></tr>
</table>
</body>
</html>`;

  return { subject, html };
}
