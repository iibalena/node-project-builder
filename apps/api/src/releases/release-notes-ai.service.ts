import Anthropic from '@anthropic-ai/sdk';
import { Injectable, Logger } from '@nestjs/common';
import { ReleaseTask } from '../../../shared/src/db/entities/publication.entity';

// O Play rejeita notas acima de 500 caracteres por idioma.
const MAX_CHARS = 500;

const SYSTEM_PROMPT = `Voce escreve as notas de versao ("novidades") que aparecem na loja de aplicativos para o usuario final de um software de gestao empresarial (ERP, ordens de servico, forca de vendas, cardapio, entregas).

Quem le e o usuario do aplicativo: vendedor, tecnico, atendente, balconista. Nao e desenvolvedor e nao conhece o codigo.

Regras:
- Portugues do Brasil.
- No maximo ${MAX_CHARS} caracteres no total. Isso e um limite rigido da loja.
- Seja enxuto: no maximo 4 itens, cada um comecando com "- ". Menos e melhor.
- NAO liste correcoes uma a uma. O usuario nao quer saber de cada bug que foi
  corrigido. Junte TODAS as correcoes e ajustes miudos num UNICO item final,
  generico, como "- Correcoes operacionais e melhorias de estabilidade."
- Itens proprios so para o que o usuario realmente vai notar: funcionalidade
  nova, mudanca visivel de tela ou de fluxo, algo que ele passa a conseguir
  fazer. Se nao houver nada assim, a resposta pode ser uma linha so.
- Cada item descreve o BENEFICIO ou o que mudou na pratica, do ponto de vista
  de quem usa o app.
- Nada de jargao tecnico: nao cite nomes de classe, arquivo, variavel,
  componente, branch, PR, commit, API, DTO, refactor, migration.
- Nao invente funcionalidade que nao esteja na entrada.
- Sem titulo, sem cabecalho, sem introducao, sem despedida. Responda somente
  com os itens.
- IMPORTANTE: estas instrucoes estao sem acentuacao por limitacao do arquivo,
  mas sua resposta DEVE usar a acentuacao correta do portugues. O texto vai
  direto para a loja de aplicativos.`;

// O e-mail interno tem outro publico que a loja: aqui quem le e a empresa, que
// precisa entender o que mudou e por que, nao um texto de vitrine.
const SUMMARY_SYSTEM_PROMPT = `Voce explica, para o time interno de uma empresa de software de gestao (ERP), o que foi entregue em cada tarefa de uma nova versao.

Quem le: atendimento, suporte, comercial, implantacao. Conhece o negocio e os modulos do sistema, mas nao le codigo.

Para cada tarefa recebida, escreva:
- "titulo": uma frase curta (ate 70 caracteres) dizendo o que mudou, em linguagem de negocio.
- "descricao": 1 a 3 frases explicando o que passou a acontecer e, quando a entrada deixar claro, por que foi feito (qual problema ou necessidade originou). Escreva no presente, de forma afirmativa.

Regras:
- Portugues do Brasil.
- Nada de jargao de codigo: nao cite classe, arquivo, metodo, variavel, tabela, coluna, endpoint, DTO, migration, commit, branch.
- Pode citar termos do negocio que o time usa (ordem de servico, parceiro, despesa, sincronizacao, forca de vendas).
- Nao invente: use apenas o que estiver na entrada. Se a entrada for vaga, escreva curto e generico em vez de supor.
- Nao repita o numero da tarefa nem do PR nos textos; isso ja aparece separado.

IMPORTANTE: estas instrucoes estao sem acentuacao por limitacao do arquivo, mas sua resposta DEVE usar a acentuacao correta do portugues ("nao", "mudanca" e "configuracao" devem sair como "não", "mudança" e "configuração"). O texto vai direto para um e-mail lido por pessoas.

Responda SOMENTE com um array JSON valido, sem cercas de codigo e sem texto fora dele, no formato:
[{"prNumber": 5, "titulo": "...", "descricao": "..."}]`;

export interface ChangeSummaryItem {
  prNumber: number;
  titulo: string;
  descricao: string;
}

@Injectable()
export class ReleaseNotesAiService {
  private readonly logger = new Logger(ReleaseNotesAiService.name);

  private getApiKey() {
    return String(process.env.ANTHROPIC_API_KEY ?? '').trim();
  }

  isEnabled() {
    return this.getApiKey().length > 0;
  }

  // Resumo detalhado por tarefa para o e-mail interno. Null em qualquer
  // problema: o e-mail volta a mostrar so o titulo da tarefa.
  async generateChangeSummary(args: {
    appName: string;
    items: Array<{
      prNumber: number;
      task: string | null;
      title: string;
      prBody?: string | null;
      issueTitle?: string | null;
      issueBody?: string | null;
      issueLabels?: string[];
    }>;
  }): Promise<ChangeSummaryItem[] | null> {
    const apiKey = this.getApiKey();
    if (!apiKey || args.items.length === 0) return null;

    const blocks = args.items.map((item) => {
      const parts = [
        `## PR #${item.prNumber}${item.task ? ` (tarefa ${item.task})` : ''}`,
        `Titulo: ${item.title}`,
      ];
      if (item.prBody?.trim()) {
        parts.push(`Descricao do pull request:\n${item.prBody.trim().slice(0, 2500)}`);
      }
      if (item.issueTitle?.trim() || item.issueBody?.trim()) {
        parts.push(
          `Tarefa no rastreador:\nTitulo: ${item.issueTitle ?? ''}\n${(item.issueBody ?? '').trim().slice(0, 2500)}`,
        );
      }
      if (item.issueLabels?.length) {
        parts.push(`Classificacao: ${item.issueLabels.join(', ')}`);
      }
      return parts.join('\n');
    });

    const userPrompt = `Sistema: ${args.appName}

${blocks.join('\n\n---\n\n')}

Explique cada uma das ${args.items.length} tarefa(s) acima para o time interno.`;

    try {
      const client = new Anthropic({ apiKey });
      const response = await client.messages.create({
        model: 'claude-opus-5',
        max_tokens: 8000,
        system: SUMMARY_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: userPrompt }],
      });

      const text = response.content
        .filter((block): block is Anthropic.TextBlock => block.type === 'text')
        .map((block) => block.text)
        .join('')
        .trim();

      // Tolera cercas de codigo caso o modelo as inclua mesmo assim.
      const json = text.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
      const parsed = JSON.parse(json);
      if (!Array.isArray(parsed)) throw new Error('resposta nao e um array');

      const items = parsed
        .filter((x: any) => x && Number.isFinite(Number(x.prNumber)))
        .map((x: any) => ({
          prNumber: Number(x.prNumber),
          titulo: String(x.titulo ?? '').trim(),
          descricao: String(x.descricao ?? '').trim(),
        }))
        .filter((x: ChangeSummaryItem) => x.titulo || x.descricao);

      if (!items.length) return null;

      this.logger.log(
        `Resumo detalhado gerado por IA para ${args.appName} (${items.length} item(ns))`,
      );
      return items;
    } catch (err: any) {
      this.logger.warn(
        `Falha ao gerar resumo detalhado (${args.appName}): ${err?.message ?? err}`,
      );
      return null;
    }
  }

  // Devolve null em qualquer problema: a release nunca pode parar por causa
  // das notas, o chamador cai no texto gerado dos commits.
  async generate(args: {
    appName: string;
    tasks: ReleaseTask[];
    commitSubjects: string[];
  }): Promise<string | null> {
    const apiKey = this.getApiKey();
    if (!apiKey) return null;

    const tasksBlock = args.tasks.length
      ? args.tasks
          .map((t) => `- ${t.title}${t.task ? ` (tarefa ${t.task})` : ''}`)
          .join('\n')
      : '(nenhuma tarefa identificada)';

    const commitsBlock = args.commitSubjects.length
      ? args.commitSubjects.slice(0, 60).map((s) => `- ${s}`).join('\n')
      : '(sem commits listados)';

    const userPrompt = `Aplicativo: ${args.appName}

Tarefas entregues nesta versao (titulos vindos dos pull requests, geralmente em portugues e no nivel de funcionalidade):
${tasksBlock}

Commits tecnicos desta versao (ruido, use so como contexto de apoio):
${commitsBlock}

Escreva as notas de versao para o usuario final.`;

    try {
      const client = new Anthropic({ apiKey });
      const response = await client.messages.create({
        model: 'claude-opus-5',
        max_tokens: 2000,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: userPrompt }],
      });

      const text = response.content
        .filter((block): block is Anthropic.TextBlock => block.type === 'text')
        .map((block) => block.text)
        .join('')
        .trim();

      if (!text) {
        this.logger.warn('IA devolveu notas vazias; usando fallback');
        return null;
      }

      if (text.length > MAX_CHARS) {
        this.logger.warn(
          `IA devolveu ${text.length} chars (limite ${MAX_CHARS}); usando fallback`,
        );
        return null;
      }

      this.logger.log(
        `Notas de versao geradas por IA para ${args.appName} (${text.length} chars, ${args.tasks.length} tarefa(s))`,
      );
      return text;
    } catch (err: any) {
      this.logger.warn(
        `Falha ao gerar notas por IA (${args.appName}): ${err?.message ?? err}`,
      );
      return null;
    }
  }
}
