import { env } from "../config/env.ts";
import { fetchComTimeout } from "../lib/fetch-with-timeout.ts";
import { comRetry } from "../lib/retry.ts";
import { logger } from "../lib/logger.ts";
import { TEMPLATE_META } from "../lib/templates.ts";
import { ehRepeticaoDeAlgum } from "../lib/similaridade.ts";

const BASE_URL = env.CHATWOOT_BASE_URL;
const TOKEN = env.CHATWOOT_API_TOKEN;

function headers() {
  return {
    "Content-Type": "application/json",
    api_access_token: TOKEN,
  };
}

function urlConta(accountId: string | number = env.CHATWOOT_ACCOUNT_ID) {
  return `${BASE_URL}/api/v1/accounts/${accountId}`;
}

export async function enviarMensagem(
  accountId: string | number,
  conversationId: string | number,
  content: string,
  options: { private?: boolean; content_type?: string; is_reaction?: boolean; reply_to?: string | number } = {},
) {
  logger.info("chatwoot", "enviarMensagem", { conversationId, contentLen: content.length, private: options.private });
  return comRetry(async () => {
    const body: Record<string, unknown> = {
      content,
      message_type: "outgoing",
      ...options,
    };

    const res = await fetchComTimeout(
      `${urlConta(accountId)}/conversations/${conversationId}/messages`,
      { method: "POST", headers: headers(), body: JSON.stringify(body) },
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`[chatwoot] enviarMensagem falhou (${res.status}): ${text}`);
    }
    return res.json();
  }, 3, 300);
}

export async function reabrirConversa(
  accountId: string | number,
  conversationId: string | number,
) {
  logger.info("chatwoot", "reabrirConversa", { conversationId });
  // toggle_status fecha a conversa se já estiver aberta — verificar antes de chamar
  const conv = await buscarConversa(accountId, conversationId) as { status?: string };
  if (conv.status === "open") {
    logger.info("chatwoot", "reabrirConversa: conversa já está aberta, ignorando toggle", { conversationId });
    return;
  }
  return comRetry(async () => {
    const res = await fetchComTimeout(
      `${urlConta(accountId)}/conversations/${conversationId}/toggle_status`,
      { method: "POST", headers: headers(), body: JSON.stringify({ status: "open" }) },
    );
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`[chatwoot] reabrirConversa falhou (${res.status}): ${text}`);
    }
    return res.json();
  }, 3, 300);
}

/**
 * Manda um aviso para um grupo interno de WhatsApp e garante que a conversa fique aberta.
 *
 * A ordem enviar→reabrir não é estética: o Baileys enfileira a mensagem e entrega ao reabrir, então
 * inverter faz o aviso falhar (ver a nota em routes/pagamento.ts). Os monitores e o alerta de venda
 * já faziam isso na mão; as tools de escalação e de lead quente não reabriam, e o aviso sumia da
 * caixa quando alguém resolvia a conversa do grupo.
 */
export async function avisarGrupo(conversationId: string | number, texto: string) {
  await enviarMensagem(env.CHATWOOT_ACCOUNT_ID, conversationId, texto);
  await reabrirConversa(env.CHATWOOT_ACCOUNT_ID, conversationId);
}

export async function enviarArquivo(
  accountId: string | number,
  conversationId: string | number,
  arquivo: Uint8Array,
  nomeArquivo: string,
  content_type: string = "audio/mpeg",
  options: { isRecordedAudio?: boolean; transcribedText?: string } = {},
) {
  logger.info("chatwoot", "enviarArquivo", { conversationId, nomeArquivo, content_type, size: arquivo.length });
  return comRetry(async () => {
    const form = new FormData();
    form.append("attachments[]", new Blob([arquivo], { type: content_type }), nomeArquivo);
    form.append("message_type", "outgoing");
    if (options.isRecordedAudio) {
      form.append("is_recorded_audio", "true");
    }
    if (options.transcribedText) {
      form.append("attachment_metadata", JSON.stringify({ transcribed_text: options.transcribedText }));
    }

    const res = await fetchComTimeout(
      `${urlConta(accountId)}/conversations/${conversationId}/messages`,
      {
        method: "POST",
        headers: { api_access_token: TOKEN },
        body: form,
        timeout: 120_000,
      },
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`[chatwoot] enviarArquivo falhou (${res.status}): ${text}`);
    }
    return res.json();
  }, 3, 300);
}

async function definirEtiquetas(
  accountId: string | number,
  conversationId: string | number,
  labels: string[],
) {
  const res = await fetchComTimeout(
    `${urlConta(accountId)}/conversations/${conversationId}/labels`,
    { method: "POST", headers: headers(), body: JSON.stringify({ labels }) },
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[chatwoot] definirEtiquetas falhou (${res.status}): ${text}`);
  }
  return res.json();
}

export async function adicionarEtiquetas(
  accountId: string | number,
  conversationId: string | number,
  labels: string[],
) {
  const conversa = await buscarConversa(accountId, conversationId) as { labels?: string[] };
  const merged = [...new Set([...(conversa.labels ?? []), ...labels])];
  return definirEtiquetas(accountId, conversationId, merged);
}

export async function listarMensagens(
  accountId: string | number,
  conversationId: string | number,
) {
  const res = await fetchComTimeout(
    `${urlConta(accountId)}/conversations/${conversationId}/messages`,
    { method: "GET", headers: headers() },
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[chatwoot] listarMensagens falhou (${res.status}): ${text}`);
  }
  return res.json();
}

/**
 * Todas as mensagens da conversa, da mais antiga para a mais nova. O endpoint devolve só a página
 * mais recente (~20); as anteriores vêm com `?before=<id da mais antiga>` até a página vir vazia.
 */
export async function listarTodasMensagens<T extends { id: number } = { id: number }>(
  accountId: string | number,
  conversationId: string | number,
  maxPaginas = 100,
): Promise<T[]> {
  const todas: T[] = [];
  let antes: number | undefined;
  for (let i = 0; i < maxPaginas; i++) {
    const qs = antes ? `?before=${antes}` : "";
    const res = await comRetry(() => fetchComTimeout(
      `${urlConta(accountId)}/conversations/${conversationId}/messages${qs}`,
      { method: "GET", headers: headers(), timeout: 20_000 },
    ), 3, 500);
    if (!res.ok) throw new Error(`[chatwoot] listarTodasMensagens falhou (${res.status}): ${await res.text()}`);
    const pagina = ((await res.json()) as { payload?: T[] }).payload ?? [];
    if (pagina.length === 0) break;
    todas.push(...pagina);
    const menorId = Math.min(...pagina.map((m) => m.id));
    if (antes !== undefined && menorId >= antes) break;
    antes = menorId;
  }
  const unicas = new Map(todas.map((m) => [m.id, m]));
  return [...unicas.values()].sort((a, b) => a.id - b.id);
}

/** Conversas com a etiqueta (payload cru do Chatwoot), paginando o endpoint de filtro. */
export async function listarConversasComLabel(
  accountId: string | number,
  label: string,
  maxPaginas = 40,
): Promise<any[]> {
  const out: any[] = [];
  for (let page = 1; page <= maxPaginas; page++) {
    let convs: any[] = [];
    try {
      const res = await fetchComTimeout(`${urlConta(accountId)}/conversations/filter?page=${page}`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({
          payload: [{ attribute_key: "labels", filter_operator: "equal_to", values: [label], query_operator: null }],
        }),
        timeout: 20_000,
      });
      if (!res.ok) break;
      convs = ((await res.json()) as { payload?: any[] }).payload ?? [];
    } catch {
      break;
    }
    if (convs.length === 0) break;
    out.push(...convs);
  }
  return out;
}

export async function buscarMensagemPorId(
  accountId: string | number,
  conversationId: string | number,
  messageId: string | number,
): Promise<string | null> {
  try {
    // Try direct endpoint first (avoids fetching all messages for long conversations)
    const res = await fetchComTimeout(
      `${urlConta(accountId)}/conversations/${conversationId}/messages/${messageId}`,
      { method: "GET", headers: headers() },
    );
    if (res.ok) {
      const msg = (await res.json()) as { content?: string | null };
      return msg.content ?? null;
    }
    // Fall back to list+find if direct endpoint not available (404 or unsupported)
    const data = await listarMensagens(accountId, conversationId);
    const msgs = (data as { payload?: unknown[] }).payload ?? [];
    const msg = msgs.find((m: unknown) => (m as { id: number }).id === Number(messageId));
    return msg ? ((msg as { content: string | null }).content ?? null) : null;
  } catch (e) {
    logger.error("chatwoot", "buscarMensagemPorId erro:", e);
    return null;
  }
}

export async function buscarKanbanBoard(
  accountId: string | number,
  boardId: string | number,
) {
  const res = await fetchComTimeout(
    `${urlConta(accountId)}/kanban/boards/${boardId}`,
    { method: "GET", headers: headers() },
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[chatwoot] buscarKanbanBoard falhou (${res.status}): ${text}`);
  }
  return res.json();
}

export async function atualizarKanbanTask(
  accountId: string | number,
  taskId: string | number,
  dados: { board_step_id?: number; title?: string; description?: string; due_date?: string },
) {
  const res = await fetchComTimeout(
    `${urlConta(accountId)}/kanban/tasks/${taskId}`,
    { method: "PATCH", headers: headers(), body: JSON.stringify(dados) },
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[chatwoot] atualizarKanbanTask falhou (${res.status}): ${text}`);
  }
  return res.json();
}

export async function moverKanbanTask(
  accountId: string | number,
  taskId: string | number,
  stepId: number,
) {
  const res = await fetchComTimeout(
    `${urlConta(accountId)}/kanban/tasks/${taskId}/move`,
    { method: "POST", headers: headers(), body: JSON.stringify({ board_step_id: stepId }) },
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[chatwoot] moverKanbanTask falhou (${res.status}): ${text}`);
  }
  return res.json();
}

export async function atualizarContato(
  accountId: string | number,
  contactId: string | number,
  custom_attributes: Record<string, unknown>,
) {
  const res = await fetchComTimeout(
    `${urlConta(accountId)}/contacts/${contactId}`,
    { method: "PATCH", headers: headers(), body: JSON.stringify({ custom_attributes }) },
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[chatwoot] atualizarContato falhou (${res.status}): ${text}`);
  }
  return res.json();
}

// Atualiza campos gerais do contato (name/phone/email/custom_attributes). Diferente de
// atualizarContato (que só mexe em custom_attributes), o objeto vai cru no PATCH — usado pelo fluxo
// de formulário para corrigir o nome de um contato pré-existente que ficou com o telefone como nome.
export async function atualizarContatoDados(
  accountId: string | number,
  contactId: string | number,
  dados: { name?: string; phone_number?: string; email?: string; custom_attributes?: Record<string, unknown> },
) {
  const res = await fetchComTimeout(
    `${urlConta(accountId)}/contacts/${contactId}`,
    { method: "PATCH", headers: headers(), body: JSON.stringify(dados) },
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[chatwoot] atualizarContatoDados falhou (${res.status}): ${text}`);
  }
  return res.json();
}

// Conversas de uma inbox com atividade desde `desdeUnix` (segundos), da mais recente pra trás.
// Para de paginar quando a página já começa a ficar mais velha que o corte.
export async function listarConversasRecentes(
  accountId: string | number,
  inboxId: string | number,
  desdeUnix: number,
  maxPaginas = 10,
): Promise<Array<Record<string, unknown> & { id: number; last_activity_at: number }>> {
  const todas: Array<Record<string, unknown> & { id: number; last_activity_at: number }> = [];
  for (let page = 1; page <= maxPaginas; page++) {
    const res = await fetchComTimeout(
      `${urlConta(accountId)}/conversations?status=all&inbox_id=${inboxId}&sort_by=last_activity_at_desc&page=${page}`,
      { method: "GET", headers: headers() },
    );
    if (!res.ok) throw new Error(`[chatwoot] listarConversasRecentes falhou (${res.status}): ${await res.text()}`);
    const data = await res.json() as { data?: { payload?: Array<Record<string, unknown> & { id: number; last_activity_at: number }> } };
    const pagina = data.data?.payload ?? [];
    todas.push(...pagina.filter((c) => c.last_activity_at >= desdeUnix));
    if (pagina.length === 0 || pagina[pagina.length - 1]!.last_activity_at < desdeUnix) break;
  }
  return todas;
}

export async function buscarConversa(
  accountId: string | number,
  conversationId: string | number,
) {
  const res = await fetchComTimeout(
    `${urlConta(accountId)}/conversations/${conversationId}`,
    { method: "GET", headers: headers() },
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[chatwoot] buscarConversa falhou (${res.status}): ${text}`);
  }
  return completarKanbanTask(accountId, await res.json() as Record<string, unknown>);
}

// 30/11/2026: depois do upgrade do Chatwoot para a 4.20 (fazer.ai), a conversa passou a trazer o
// card só como { id } — sem board_id, etapa, descrição nem board.steps, e sem kanban_board. Tudo
// que lia o card de dentro da conversa quebrou em silêncio: o pagamento não achava o card do funil
// (Natália e Arnald pagaram e o grupo não soube), o agente não movia o lead e o template não
// levava o card para "Primeira mensagem". Aqui o card completo é buscado e reposto no formato
// antigo, então os chamadores não precisam saber da mudança.
export async function buscarKanbanTask(
  accountId: string | number,
  taskId: number,
): Promise<Record<string, unknown>> {
  const res = await fetchComTimeout(
    `${urlConta(accountId)}/kanban/tasks/${taskId}`,
    { method: "GET", headers: headers() },
  );
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[chatwoot] buscarKanbanTask falhou (${res.status}): ${text}`);
  }
  return await res.json() as Record<string, unknown>;
}

/** Card "enxuto" ({ id } sem board_id) → busca o completo. Falha na busca mantém o enxuto. */
export function cardIncompleto(task: unknown): task is { id: number } {
  if (!task || typeof task !== "object") return false;
  const t = task as Record<string, unknown>;
  return typeof t["id"] === "number" && t["board_id"] === undefined;
}

export async function completarKanbanTask<T extends Record<string, unknown>>(
  accountId: string | number,
  conversa: T,
): Promise<T> {
  const task = conversa?.["kanban_task"];
  if (!cardIncompleto(task)) return conversa;
  try {
    const completo = await buscarKanbanTask(accountId, task.id);
    const c = conversa as Record<string, unknown>;
    c["kanban_task"] = completo;
    if (!c["kanban_board"] && completo["board"]) c["kanban_board"] = completo["board"];
  } catch (e) {
    logger.warn("chatwoot", "Falha ao completar o card da conversa", { taskId: task.id, erro: String(e) });
  }
  return conversa;
}

export async function marcarComoLida(
  accountId: string | number,
  conversationId: string | number,
) {
  const res = await fetchComTimeout(
    `${urlConta(accountId)}/conversations/${conversationId}/update_last_seen`,
    { method: "POST", headers: headers(), body: JSON.stringify({}) },
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[chatwoot] marcarComoLida falhou (${res.status}): ${text}`);
  }
  return res.json();
}

export async function atualizarPresenca(
  accountId: string | number,
  conversationId: string | number,
  typing: boolean | "recording",
) {
  const typing_status = typing === "recording" ? "recording" : typing ? "on" : "off";
  const res = await fetchComTimeout(
    `${urlConta(accountId)}/conversations/${conversationId}/toggle_typing_status`,
    { method: "POST", headers: headers(), body: JSON.stringify({ typing_status }) },
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[chatwoot] atualizarPresenca falhou (${res.status}): ${text}`);
  }
  return res.json();
}

// Registro (por conversa) dos textos enviados como "apresentação de mídia" (o mensagem_antes
// dos áudios). O LLM às vezes repete esse mesmo texto no output final, gerando duplicação.
// Guardamos o que já foi enviado para filtrar blocos duplicados no envio de texto.
const textosMidiaPorConversa = new Map<string, string[]>();
// Paralelo: guarda o texto ORIGINAL (não normalizado) das apresentações de mídia deste turno,
// para persistir no histórico depois (ver executarAgente / obterTextosMidia).
const textosMidiaOriginaisPorConversa = new Map<string, string[]>();
// Registro PERSISTENTE entre runs (não é zerado por limparTextosMidia a cada turno). Fecha a
// corrida do #3: numa run concorrente (2ª msg do lead), a tool de mídia é deduped e NÃO registra
// o mensagem_antes de novo, e o limparTextosMidia do início da run zerou o registro do turno —
// então a cópia do texto na resposta da run concorrente não era filtrada e vazava duplicada.
// Como as apresentações de mídia são frases únicas (uma vez por conversa), manter persistente
// não causa falso-positivo em turnos legítimos posteriores.
const textosMidiaPersistentePorConversa = new Map<string, string[]>();
// Cap por conversa: os registros de filtro nunca eram limpos e cresciam indefinidamente por
// processo. As apresentações de mídia são poucas por conversa, então 20 é folgado.
const MAX_TEXTOS_FILTRO = 20;
// Normalização LEVE, específica dos filtros por regex (blocoNarraEnvioMidia, blocoNarraAcaoInterna,
// blocoTemFraseProibida). Ela PRESERVA acentos de propósito — vários desses regexes dependem
// deles (ex.: /[áa]udio|v[íi]deo|imagem/). Não confundir com `normalizar` de lib/similaridade.ts,
// que remove acentos e serve à comparação por trigramas. As duas coexistem por isso.
function normalizarTextoMidia(s: string): string {
  return (s ?? "").toLowerCase().replace(/[.,!?;:]/g, "").replace(/\s+/g, " ").trim();
}
function acrescentarComCap(mapa: Map<string, string[]>, chave: string, texto: string): void {
  const arr = mapa.get(chave) ?? [];
  arr.push(texto);
  mapa.set(chave, arr.slice(-MAX_TEXTOS_FILTRO));
}
// Registra um texto de apresentação de mídia que FOI enviado ao lead: entra nos registros de
// filtro E na lista de originais (que vira histórico via obterTextosMidia).
export function registrarTextoMidia(idConversa: string | number, texto: string): void {
  const orig = (texto ?? "").trim();
  if (!orig) return;
  const chave = String(idConversa);
  registrarTextoMidiaNaoEnviado(idConversa, orig);
  acrescentarComCap(textosMidiaOriginaisPorConversa, chave, orig);
}
// Registro de que uma MÍDIA saiu (áudio, vídeo, imagem). O histórico só guardava o mensagem_antes,
// então a IA não sabia que o áudio 2 já tinha ido e o reofereceu junto com o vídeo (simulação de
// 01/10/2026). A linha entra no histórico como fala da IA; o prompt explica o que ela é e o filtro
// de jargão impede que ela chegue ao lead se o modelo copiar.
export const MARCA_MIDIA_ENVIADA = "[enviado ao lead:";
export function registrarMidiaEnviada(idConversa: string | number, rotulo: string): void {
  registrarTextoMidia(idConversa, `${MARCA_MIDIA_ENVIADA} ${rotulo}]`);
}
// Registra um texto que NÃO foi enviado ao lead (descartado por já ter sido dito, ou preâmbulo de
// tool que o LLM duplicou no output). Entra só nos registros de FILTRO — nunca no histórico, senão
// gravaríamos uma mensagem fantasma que o lead nunca viu.
export function registrarTextoMidiaNaoEnviado(idConversa: string | number, texto: string): void {
  const orig = (texto ?? "").trim();
  if (!orig) return;
  const chave = String(idConversa);
  acrescentarComCap(textosMidiaPorConversa, chave, orig);
  acrescentarComCap(textosMidiaPersistentePorConversa, chave, orig);
}
export function limparTextosMidia(idConversa: string | number): void {
  textosMidiaPorConversa.delete(String(idConversa));
  textosMidiaOriginaisPorConversa.delete(String(idConversa));
}
// Textos ORIGINAIS de apresentação de mídia (mensagem_antes) enviados neste turno. Usado para
// persistir no histórico: as tools de mídia mandam esse texto pro WhatsApp mas não o salvavam no
// n8n_historico; numa corrida de concorrência (2ª msg do lead gerando run paralela), a run
// seguinte não via a etapa e a repetia (duplicação da conv 4700).
export function obterTextosMidia(idConversa: string | number): string[] {
  return textosMidiaOriginaisPorConversa.get(String(idConversa)) ?? [];
}
// Retorna true se o bloco de texto já foi enviado como apresentação de mídia nesta conversa
// (está contido em algum mensagem_antes registrado) — ou seja, é uma duplicata a descartar.
export function blocoDuplicaMidia(idConversa: string | number, bloco: string): boolean {
  const chave = String(idConversa);
  // Considera o registro do turno E o persistente (cross-run) — o persistente cobre a corrida
  // em que a run concorrente não re-registrou o mensagem_antes (#3).
  const arr = [...(textosMidiaPorConversa.get(chave) ?? []), ...(textosMidiaPersistentePorConversa.get(chave) ?? [])];
  if (arr.length === 0) return false;
  // Comparação tolerante a PARÁFRASE. Antes era substring exata, que deixava passar
  // "Vi que você é formado em Medicina..." quando o registrado era
  // "Acabei de ver que você é formado em Medicina..." (duplicação da conv 5385).
  return ehRepeticaoDeAlgum(bloco, arr);
}

// Snapshot do que a IA já disse ao lead nos últimos turnos desta conversa. Preenchido pelo grafo
// a partir do histórico (n8n_historico_mensagens) antes de qualquer tool rodar, e consultado pelas
// tools de mídia antes de enviar o mensagem_antes. Fecha o caso em que o LLM escreve a reação como
// texto num turno e a repete no mensagem_antes do turno seguinte (duplicação da conv 5525).
const saidasRecentesPorConversa = new Map<string, string[]>();
const MAX_SAIDAS_RECENTES = 6; // ~2-3 turnos: o bastante para pegar a repetição sem falso-positivo

export function registrarSaidasRecentes(idConversa: string | number, textos: string[]): void {
  saidasRecentesPorConversa.set(
    String(idConversa),
    textos.map(t => (t ?? "").trim()).filter(Boolean).slice(-MAX_SAIDAS_RECENTES),
  );
}

/**
 * A bolha repete algo que a IA já disse nos turnos anteriores? Na conv 9619 (03/10/2026) o lead
 * respondeu "Combinado" à despedida e recebeu as MESMAS duas bolhas de novo ("Vou te chamar na
 * segunda-feira pra ver como ficou." / "Boa reflexão e até segunda!"): o filtro de saída só
 * comparava com as apresentações de mídia. Link e preço ficam de fora: reenviar a pedido do lead
 * é legítimo, e descartar deixaria o lead sem o que pediu.
 */
export function blocoRepeteSaidaRecente(idConversa: string | number, bloco: string): boolean {
  if (/https?:\/\/|R\$\s?\d/i.test(bloco)) return false;
  const anteriores = saidasRecentesPorConversa.get(String(idConversa)) ?? [];
  return anteriores.length > 0 && ehRepeticaoDeAlgum(bloco, anteriores);
}

/**
 * Bolha só de emoji/pontuação ("👍"). O prompt proíbe: pra reagir existe o Reagir_mensagem. Depois
 * de combinar o retorno, a IA reagia com 👍 E escrevia "👍" como mensagem (simulação da conv 9619).
 */
export function blocoSoEmoji(bloco: string): boolean {
  const t = (bloco ?? "").trim();
  return t !== "" && t.replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f\s.,!?…]/gu, "") === "";
}

/** O que a IA já disse recentemente: histórico do turno + apresentações de mídia deste processo. */
export function saidasRecentes(idConversa: string | number): string[] {
  const chave = String(idConversa);
  return [
    ...(saidasRecentesPorConversa.get(chave) ?? []),
    ...(textosMidiaPersistentePorConversa.get(chave) ?? []),
  ];
}

// Retorna true se o bloco é apenas uma NARRAÇÃO de envio de mídia ("vou te mandar o áudio",
// "vou enviar agora", "vou te mandar agora") emitida pelo LLM no output final. A tool de
// áudio/vídeo já enviou a mídia junto com o texto de apresentação (mensagem_antes), então essa
// narração vira uma bolha duplicada. Diferente de blocoDuplicaMidia, pega paráfrases que não
// batem literalmente com o mensagem_antes registrado.
// Só vale quando houve mídia apresentada neste turno (há mensagem_antes registrado) — assim NÃO
// filtra narração legítima em turnos sem mídia (ex.: "vou te passar o link de pagamento agora").
export function blocoNarraEnvioMidia(idConversa: string | number, bloco: string): boolean {
  const arr = textosMidiaPorConversa.get(String(idConversa));
  if (!arr || arr.length === 0) return false;
  const b = normalizarTextoMidia(bloco);
  if (!b) return false;
  const anunciaEnvio =
    /\bvou\b.{0,15}\b(mandar|enviar|passar|mostrar)\b/.test(b) ||
    /\bte (mando|envio|mandarei|enviarei)\b/.test(b);
  const citaMidia = /[áa]udio|v[íi]deo|imagem/.test(b);
  // CONVITE REDUNDANTE a consumir a mídia ("dá uma olhada no vídeo e me conta o que mais te chamou
  // atenção"). O mensagem_antes JÁ convidou; a paráfrase escapava do anunciaEnvio (não tem "vou
  // mandar") e do blocoDuplicaMidia (não bate literalmente), e o lead recebia a mesma frase duas
  // vezes — conv 6005. Só filtra quando cita a mídia, para não pegar "dá uma olhada no link".
  const conviteRedundante =
    /\b(d[áa]\s+uma\s+(olhada|olhadinha|conferida)|assiste|assista|confere|confira|escuta|ouve)\b/.test(b) && citaMidia;
  if (!anunciaEnvio && !conviteRedundante) return false;
  if (conviteRedundante) return true;
  // Confirma que é narração de MÍDIA: cita áudio/vídeo/imagem, ou é um anúncio curto e sem
  // conteúdo ("vou te mandar agora"). Num turno de mídia, esse tipo de bolha nunca carrega info nova.
  const soAnuncio = b.split(" ").length <= 6;
  return citaMidia || soAnuncio;
}

// Retorna true se o bloco narra ao lead uma AÇÃO INTERNA de Kanban/CRM ("vou mover a tarefa
// para Aguardando Pagamento", "vou atualizar o status na descrição", "vou mudar de etapa").
// Mover card / etapa / tarefa / status é controle interno — o lead nunca deve ver isso. O LLM
// às vezes verbaliza a instrução do Atualizar_tarefa em vez de só chamar a ferramenta. Rede de
// segurança determinística (independente do prompt).
export function blocoNarraAcaoInterna(bloco: string): boolean {
  // Nota/resumo em 3ª pessoa sobre o lead vazada como mensagem ("Conversei com Fulana, que está
  // interessada...", "no caso dela"). "Conversei com <Nome próprio>" = a IA falando do lead para
  // terceiros. Casa a frase sem ligar pra maiúscula, mas exige que a palavra seguinte comece com
  // MAIÚSCULA (nome próprio) — distingue de "conversei com o time financeiro".
  const mConversei = bloco.match(/\bconversei com\s+(\S)/i);
  if (mConversei && /[A-ZÀ-Ú]/.test(mConversei[1]!)) return true;
  const b = normalizarTextoMidia(bloco);
  if (!b) return false;
  if (/\bno caso (dela|dele)\b/.test(b)) return true;
  const acao = /\b(mover|movendo|movi|atualiz\w+|incluir|registrar|mudar|mudando)\b/;
  const objeto = /\b(tarefa|o card|no card|do card|a etapa|de etapa|no kanban|na descri\w+|o status|status na descri\w+)\b/;
  if (acao.test(b) && objeto.test(b)) return true;
  // menção ao nome interno da etapa como destino de um movimento
  if (/\bmov\w+\b/.test(b) && /\b(aguardando pagamento|conex[ãa]o|perdido|novo lead|nutrir)\b/.test(b)) return true;
  return false;
}

// Retorna true se o bloco é (ou contém) o NOME LITERAL de uma ferramenta interna. O LLM às vezes
// escreve "Enviar_audio_walker_2" como texto em vez de chamar a tool (conversa 4154). Esses nomes
// com underscore nunca aparecem em conversa real, então basta detectá-los.
const NOMES_TOOLS = /\b(enviar_audio_walker_\d|enviar_video_plataforma|enviar_imagem_entregaveis|atualizar_tarefa|escalar_humano|reagir_mensagem|buscar_contexto_similar)\b/i;
export function blocoEhNomeDeTool(bloco: string): boolean {
  return NOMES_TOOLS.test(bloco);
}

// Retorna true se o bloco contém uma frase de despedida/robótica explicitamente BANIDA pelo
// roteiro ("boa sorte", "à disposição", "fica à vontade", "estou aqui para ajudar", "se precisar
// … me avisa", "qualquer coisa me chama"). O prompt já as proíbe, mas o LLM às vezes as usa no fim
// da conversa (sobretudo na fase de pagamento). Rede de segurança determinística que remove o bloco.
export function blocoTemFraseProibida(bloco: string): boolean {
  const b = normalizarTextoMidia(bloco);
  if (!b) return false;
  const proibidas = [
    /\bboa sorte\b/,
    // "estou/fico à disposição" — ancorado no verbo (o \b não funciona antes de "à", que não é
    // caractere \w) e evita falso-positivo com "a disposição das questões"
    /\b(estou|fico|fica|ficamos|estamos|sigo|seguimos)\s+[àa]\s+disposi[çc][ãa]o\b/,
    /\bfi(ca|que) [àa] vontade\b/, // "fica à vontade", "fique à vontade"
    // "estou aqui/por aqui (para ajudar…)" — sinal de disponibilidade passiva
    /\bestou (aqui|por aqui)\b/,
    /\bconte comigo\b/,
    // "Dá uma olhada com calma e me avisa" (conv 9380, logo depois do preço): devolve a decisão
    // pro lead e mata a urgência que o roteiro pede depois do preço.
    /\b(d[áa] uma olhada|olha|olhar|pensa|pensar|v[êe]r?|analisa|analisar|decide|decidir)\s+com calma\b/,
    // Família "se precisar/qualquer dúvida … me avisa / é só me avisar / estou aqui". Exige a
    // ABERTURA passiva + um VERBO DE OFERTA na mesma frase (as frases já vêm divididas). Assim NÃO
    // pega CTAs ativos como "me avisa quando finalizar" (sem abertura passiva) nem respostas
    // legítimas como "se precisar parcelar em mais vezes, dá pra fazer no link" (sem verbo de oferta).
    // Sem \b ao redor do ".*": em JS, "é"/"ú" não são \w, então \b antes de "é só" / depois de
    // "dúvida" falharia. A exigência de abertura passiva + verbo de oferta já evita falso-positivo.
    /\b(se precisar|se tiver (mais )?(alguma )?d[úu]vida|qualquer (coisa|d[úu]vida)).*(me avis|me cham|[ée] s[óo] (me )?(avis|cham|fal)|estou (aqui|por aqui)|conte comigo)/,
    // Conv 9619 (03/10/2026), apontadas pelo Gusthavo como "cara de IA, humano nenhum fala isso":
    // o papagaio que abre devolvendo a fala do lead ("Você mencionou que quer refletir sobre os
    // valores..."), o "boa reflexão" da despedida e o "é importante se sentir seguro na decisão".
    /^voc[eê] (mencionou|disse|falou|comentou|me disse|me falou) que\b/,
    /\bboa reflex[ãa]o\b/,
    /(^|\s)[ée] importante (voc[eê] )?se sentir segur[oa]\b/,
  ];
  if (proibidas.some((re) => re.test(b))) return true;

  // ANÚNCIO DO PRÓXIMO PASSO — a bolha que narra o que a IA vai fazer, em vez de fazer. Cada uma
  // gasta uma bolha do teto sem entregar nada, e o próprio roteiro já as bane ("é PROIBIDO
  // anunciar o link antes de mandá-lo"). Na conv 7021 saíram duas: "Vou te mostrar os planos que
  // fazem sentido pro teu momento." logo antes do pitch e "Vou deixar tudo pronto para você."
  // logo antes do fechamento. Regexes estreitos de propósito: a resposta legítima de
  // "quanto fica em 3x?" ("Vou te passar o link de pagamento — nele você consegue simular...")
  // traz conteúdo real e precisa passar, por isso a família do link exige frase curta e sem URL.
  const anunciaProximoPasso =
    /^vou (te |lhe )?mostrar (os |o |as |a )?(plano|op[çc][ãa]o|valor)/.test(b) ||
    /^vou deixar tudo (pronto|certo|preparado)/.test(b) ||
    (/^vou (te |lhe )?(passar|mandar|enviar|gerar).{0,20}\blink\b/.test(b) &&
      !/peritowalker\.com\.br/.test(b) &&
      b.split(/\s+/).length <= 12);
  if (anunciaProximoPasso) return true;

  // "é uma excelente escolha" e parentes: elogio à decisão do lead, sem conteúdo. Vira bolha
  // sozinha logo depois de ele escolher o plano (conv 7021) e só atrasa o link.
  if (/\b(excelente|[óo]tima|[óo]timo|boa|perfeita|[ée] a melhor) escolha\b/.test(b)) return true;

  // BOLHA DE PURA VALIDAÇÃO ("Ótimo, Analyce!", "Perfeito!", "Maravilha, João"). O prompt proíbe
  // desde sempre, mas o LLM abre respostas com ela e o lead recebe uma bolha vazia de conteúdo
  // (conv 6671). Só derruba quando a frase é SÓ isso: "Maravilha, o plano que faz sentido..."
  // carrega conteúdo e passa. O "de nada" entra aqui pelo mesmo motivo — encerra o turno sem
  // próximo passo, que é o fecho morto que o roteiro bane.
  // Os verbos de acolhimento ("Entendo, Julia.", "Claro!", "Combinado, Gabriela!") entram pela
  // mesma porta: isolados numa bolha eles são exatamente o "Claro!" que a REGRA DO ECO chama de
  // resposta vazia. Se a resposta INTEIRA virar isso, a salvaguarda de enviarTextoComHistorico
  // relaxa este filtro e manda assim mesmo — ninguém fica em silêncio.
  const soValidacao =
    /^(que )?(bom|[óo]timo|perfeito|maravilha|show|boa|legal|isso|massa|top|de nada|imagina|disponha|entendo|entendi|claro|tranquil[oa]|beleza|certo|combinado)\b/.test(b) &&
    b.split(/\s+/).length <= 4;
  return soValidacao;
}

// Jargão INTERNO de estratégia de venda que nunca deve aparecer numa mensagem ao lead. O LLM às
// vezes vaza fragmentos das próprias instruções do prompt ("isso derruba a barreira sem rebaixar a
// âncora" — conv 5577) ou termos de tática comercial. Rede de segurança determinística (o prompt
// já não deveria expor isso, mas o filtro garante que nunca chegue ao lead).
const JARGAO_INTERNO = [
  /derruba(r|)\s+a\s+barreira/,
  /rebaixar\s+a\s+[âa]ncora/,
  /\bancoragem\b/,
  /\bdownsell\b/,
  /\bupsell\b/,
  /\bprova social\b/,
  /\bgatilho(s)?\s+menta(l|is)\b/,
  /\bquebra\s+de\s+obje[çc][ãa]o/,
  /\[enviado ao lead/,
  // Anotação de bastidor entre colchetes ("[print enviado: aprovado da Farmácia]"): o modelo imita
  // o registro de mídia do histórico com outras palavras. Bolha que é SÓ isso nunca vai ao lead.
  /^\[[^\]]{0,80}\]$/,
];
export function blocoVazaJargaoInterno(bloco: string): boolean {
  const b = normalizarTextoMidia(bloco);
  if (!b) return false;
  return JARGAO_INTERNO.some((re) => re.test(b));
}

// Calcula um tempo de "digitando" proporcional ao tamanho do texto, simulando a velocidade
// de digitação de um humano. Assim uma mensagem longa demora mais para "ser digitada" que um
// "sim" curto. Limitado entre minMs e maxMs para não ficar instantâneo nem eterno.
export function calcularDelayDigitando(texto: string, minMs = 6000, maxMs = 20000): number {
  const chars = (texto ?? "").length;
  // Ritmo de quem digita no celular. Era 12 (3-12s): as bolhas saíam rápido demais e, junto com
  // o áudio chegando logo em seguida, denunciavam que era IA. Piso/teto 4-15s → 6-20s em 04/10/2026,
  // a pedido do Gusthavo (conv 9614: bolhas em sequência rápida demais).
  const CHARS_POR_SEGUNDO = 8;
  const ms = Math.round((chars / CHARS_POR_SEGUNDO) * 1000);
  return Math.min(Math.max(ms, minMs), maxMs);
}

// Mantém o status "digitando" visível durante TODO o intervalo `ms`, renovando a presença
// periodicamente (o WhatsApp expira o status após ~10s). NÃO desliga no fim: o "digitando"
// some sozinho quando a próxima mensagem/mídia é enviada. Serve como intervalo natural entre
// mensagens e para dar tempo de uma mídia (áudio/vídeo/imagem) carregar antes da próxima.
export async function pausaComDigitando(
  accountId: string | number,
  conversationId: string | number,
  ms = 5000,
  status: true | "recording" = true,
) {
  let restante = ms;
  const intervalo = 4000; // renova o "digitando" antes de expirar
  while (restante > 0) {
    try {
      await atualizarPresenca(accountId, conversationId, status);
    } catch { /* se a presença falhar, ainda respeita o delay */ }
    const espera = Math.min(restante, intervalo);
    await new Promise(r => setTimeout(r, espera));
    restante -= espera;
  }
}

export async function atualizarAtributosConversa(
  accountId: string | number,
  conversationId: string | number,
  custom_attributes: Record<string, unknown>,
) {
  const res = await fetchComTimeout(
    `${urlConta(accountId)}/conversations/${conversationId}`,
    { method: "PATCH", headers: headers(), body: JSON.stringify({ custom_attributes }) },
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[chatwoot] atualizarAtributosConversa falhou (${res.status}): ${text}`);
  }
  return res.json();
}

export interface ContatoBusca {
  id: number;
  name: string;
  phone_number?: string;
  email?: string;
  custom_attributes?: Record<string, unknown>;
}

/** Todos os contatos que a busca do Chatwoot devolve para a query (pode haver duplicados da mesma pessoa). */
export async function buscarContatosPorQuery(
  accountId: string | number,
  query: string,
): Promise<ContatoBusca[]> {
  const url = `${urlConta(accountId)}/contacts/search?q=${encodeURIComponent(query)}&include_contacts=true`;
  const res = await fetchComTimeout(url, { method: "GET", headers: headers() });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[chatwoot] buscarContatoPorQuery falhou (${res.status}): ${text}`);
  }

  const data = await res.json() as { payload: ContatoBusca[] };
  return data.payload ?? [];
}

export async function buscarContatoPorQuery(
  accountId: string | number,
  query: string,
): Promise<ContatoBusca | null> {
  return (await buscarContatosPorQuery(accountId, query))[0] ?? null;
}

export async function buscarConversasDoContato(
  accountId: string | number,
  contactId: number,
): Promise<Array<{ id: number; inbox_id: number; kanban_task?: Record<string, unknown> }>> {
  const res = await fetchComTimeout(
    `${urlConta(accountId)}/contacts/${contactId}/conversations`,
    { method: "GET", headers: headers() },
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[chatwoot] buscarConversasDoContato falhou (${res.status}): ${text}`);
  }

  const data = await res.json() as { payload: Array<{ id: number; inbox_id: number; kanban_task?: Record<string, unknown> }> };
  return Promise.all((data.payload ?? []).map((c) => completarKanbanTask(accountId, c)));
}

export async function enviarTemplate(
  accountId: string | number,
  conversationId: string | number,
  templateName: string,
  conteudo?: string,
  processedParams?: Record<string, string>,
) {
  // Idioma e cabeçalho de mídia vêm do mapa TEMPLATE_META (default: pt_BR, sem mídia).
  const meta = TEMPLATE_META[templateName];
  const language = meta?.language ?? "pt_BR";
  // Se o template não tem variável (bodyVars 0), NÃO envia processed_params — evita a Meta
  // rejeitar "param a mais" (ex.: template reaprovado sem {{1}} recebendo {{1}} do caller).
  const bodyParams = meta?.bodyVars === 0 ? {} : (processedParams ?? {});
  // Sem mídia: params do corpo na raiz ({ "1": "João" }). Com cabeçalho de mídia, o Chatwoot
  // exige o formato estruturado { body: {...}, header: { media_url, media_type } }.
  const processedParamsFinal = meta?.mediaUrl
    ? { body: bodyParams, header: { media_url: meta.mediaUrl, media_type: meta.mediaType ?? "image" } }
    : bodyParams;

  const payload = {
    message_type: "outgoing",
    content_type: "text",
    content: conteudo ?? " ",
    template_params: {
      name: templateName,
      category: "MARKETING",
      language,
      // Variáveis do corpo do template Meta (posicionais): { "1": "João" } → {{1}}
      processed_params: processedParamsFinal,
    },
  };
  logger.debug("enviar-template", `Enviando template "${templateName}" para conversa ${conversationId} (account ${accountId})`);
  logger.debug("enviar-template", `POST body=${JSON.stringify(payload)}`);

  const res = await fetchComTimeout(
    `${urlConta(accountId)}/conversations/${conversationId}/messages`,
    {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(payload),
    },
  );

  if (!res.ok) {
    const text = await res.text();
    logger.error("enviar-template", `Falha ao enviar template: status=${res.status} body=${text}`);
    throw new Error(`[chatwoot] enviarTemplate falhou (${res.status}): ${text}`);
  }
  const result = await res.json();
  logger.debug("enviar-template", `Template enviado com sucesso: ${JSON.stringify(result)}`);
  return result;
}

// Palavras do gatilho de "grupo de espera" (mensagem inicial de anúncio, NÃO uma resposta real).
const GRUPO_ESPERA_KEYWORDS_MSG = ["grupo de espera", "grupo de espero", "acesso ao grupo", "entrar no grupo"];

export async function contarMensagensIncoming(
  accountId: string | number,
  conversationId: string | number,
  opts?: { ignorarGrupoEspera?: boolean },
): Promise<number> {
  const data = await listarMensagens(accountId, conversationId) as {
    payload?: Array<{ message_type: number; content?: string | null; content_attributes?: { deleted?: boolean } }>;
  };
  const msgs = data.payload ?? [];
  return msgs.filter(m => {
    if (m.message_type !== 0) return false;
    // Ignora mensagens excluídas (soft-delete do Chatwoot).
    if (m.content_attributes?.deleted === true) return false;
    // Ignora o "quero acesso ao grupo de espera": é o gatilho do anúncio, não resposta do lead.
    // Sem isso, TODO lead de anúncio conta como "já respondeu" e a sequência de follow-up nunca dispara.
    if (opts?.ignorarGrupoEspera) {
      const c = (m.content ?? "").toLowerCase();
      if (GRUPO_ESPERA_KEYWORDS_MSG.some(k => c.includes(k))) return false;
    }
    return true;
  }).length;
}

// Retorna true se a última mensagem real da conversa foi do lead (type 0)
// Ignora mensagens de atividade (type 2). Usado para detectar se o lead
// respondeu APÓS a última mensagem do agente — caso contrário o follow-up deve ser enviado.
export async function verificarLeadRespondeuUltimo(
  accountId: string | number,
  conversationId: string | number,
): Promise<boolean> {
  const data = await listarMensagens(accountId, conversationId) as { payload?: Array<{ message_type: number; created_at: number; private?: boolean }> };
  // Nota privada (transcrição de áudio, nota pro atendente) é outgoing mas o lead não vê: contá-la
  // faria o lead que acabou de falar parecer respondido.
  const msgs = (data.payload ?? []).filter(m => (m.message_type === 0 || m.message_type === 1) && !m.private);
  if (msgs.length === 0) return false;
  const ultima = msgs.sort((a, b) => b.created_at - a.created_at)[0]!;
  return ultima.message_type === 0;
}

/**
 * Minutos desde a última mensagem DO LEAD (incoming). `null` quando ele nunca falou.
 *
 * O lembrete de abandono de checkout sai 20 minutos depois do link, o que só faz sentido contra
 * SILÊNCIO. Na conv 6890 a lead recebeu o link, respondeu "Combinado!" um minuto depois e levou
 * "travou alguma coisa na hora de finalizar?" 22 minutos mais tarde — cobrando quem tinha acabado
 * de dizer que ia fazer.
 */
export async function minutosDesdeUltimaMensagemLead(
  accountId: string | number,
  conversationId: string | number,
): Promise<number | null> {
  const data = await listarMensagens(accountId, conversationId) as { payload?: Array<{ message_type: number; created_at: number }> };
  return minutosDesdeUltimaIncoming(data.payload ?? []);
}

/** A parte pura da função acima — testável sem rede (mesma ideia de routes/webhook-filtros.ts). */
export function minutosDesdeUltimaIncoming(
  mensagens: Array<{ message_type: number; created_at: number }>,
  agoraSeg: number = Date.now() / 1000,
): number | null {
  const doLead = mensagens.filter((m) => m.message_type === 0);
  if (doLead.length === 0) return null;
  const maisRecente = Math.max(...doLead.map((m) => m.created_at));
  return (agoraSeg - maisRecente) / 60;
}

// Conteúdo da última mensagem ENVIADA pelo agente (outgoing, type 1) na conversa.
// Usado para evitar reenviar um follow-up idêntico ao último (ex.: template de fallback
// repetido em posições consecutivas fora da janela de 24h). Retorna "" se não houver.
export async function ultimaMensagemAgente(
  accountId: string | number,
  conversationId: string | number,
): Promise<string> {
  try {
    const data = await listarMensagens(accountId, conversationId) as {
      payload?: Array<{ message_type: number; content?: string | null; created_at: number; private?: boolean }>;
    };
    const outs = (data.payload ?? []).filter(m => m.message_type === 1 && !m.private && (m.content ?? "").trim() !== "");
    if (outs.length === 0) return "";
    return outs.sort((a, b) => b.created_at - a.created_at)[0]!.content ?? "";
  } catch (e) {
    logger.warn("chatwoot", "ultimaMensagemAgente erro:", e);
    return "";
  }
}

// Há quanto tempo saiu a PRIMEIRA mensagem nossa nesta conversa (a abertura, para um card em
// "Primeira mensagem"). Considera só a página que a API devolve. Sem saída → Infinity, para quem
// usa isto como "ainda é cedo?" seguir o fluxo normal.
export async function msDesdePrimeiraSaida(
  accountId: string | number,
  conversationId: string | number,
): Promise<number> {
  try {
    const data = await listarMensagens(accountId, conversationId) as {
      payload?: Array<{ message_type: number; created_at: number }>;
    };
    const saidas = (data.payload ?? []).filter(m => m.message_type === 1);
    if (saidas.length === 0) return Infinity;
    const primeira = Math.min(...saidas.map(m => m.created_at));
    return Date.now() - primeira * 1000;
  } catch (e) {
    logger.warn("chatwoot", "msDesdePrimeiraSaida erro:", e);
    return Infinity;
  }
}

// Verifica se o lead enviou mensagem nas últimas 24h (janela ativa do WhatsApp)
export async function verificarJanela24h(
  accountId: string | number,
  conversationId: string | number,
): Promise<boolean> {
  try {
    const data = await listarMensagens(accountId, conversationId) as {
      payload?: Array<{ message_type: number; created_at: number }>;
    };
    const msgs = data.payload ?? [];
    const incomings = msgs.filter(m => m.message_type === 0);
    if (incomings.length === 0) return false;
    const ultima = incomings.sort((a, b) => b.created_at - a.created_at)[0]!;
    const agoraSegundos = Date.now() / 1000;
    return (agoraSegundos - ultima.created_at) < 24 * 60 * 60;
  } catch (e) {
    logger.warn("chatwoot", "verificarJanela24h erro:", e);
    return false;
  }
}

// Quanto tempo (ms) ainda resta da janela grátis de 24h, a partir da última mensagem
// do lead. Retorna <= 0 se a janela já fechou ou o lead nunca escreveu (envio exige
// template pago). Usado para "espremer" follow-ups pra dentro da janela e economizar
// envios pagos à Meta.
export async function msRestantesJanela24h(
  accountId: string | number,
  conversationId: string | number,
): Promise<number> {
  try {
    const data = await listarMensagens(accountId, conversationId) as {
      payload?: Array<{ message_type: number; created_at: number }>;
    };
    const incomings = (data.payload ?? []).filter(m => m.message_type === 0);
    if (incomings.length === 0) return 0;
    const ultima = incomings.sort((a, b) => b.created_at - a.created_at)[0]!;
    const fechamentoMs = (ultima.created_at + 24 * 60 * 60) * 1000;
    return fechamentoMs - Date.now();
  } catch (e) {
    logger.warn("chatwoot", "msRestantesJanela24h erro:", e);
    return 0;
  }
}

export async function criarContato(
  accountId: string | number,
  dados: { name: string; phone_number?: string; email?: string; custom_attributes?: Record<string, unknown> },
): Promise<{ id: number; name: string }> {
  logger.debug("criar-contato", `Criando contato: ${JSON.stringify(dados)} (account ${accountId})`);
  const res = await fetchComTimeout(
    `${urlConta(accountId)}/contacts`,
    { method: "POST", headers: headers(), body: JSON.stringify(dados) },
  );

  if (!res.ok) {
    const text = await res.text();
    logger.error("criar-contato", `Falha ao criar contato: status=${res.status} body=${text}`);
    throw new Error(`[chatwoot] criarContato falhou (${res.status}): ${text}`);
  }
  const raw = await res.json();
  logger.debug("criar-contato", `Resposta criarContato: ${JSON.stringify(raw)}`);
  // API pode retornar { payload: { contact: { id, name } } } ou { id, name } direto
  const contato = (raw as { payload?: { contact?: { id: number; name: string } } }).payload?.contact ?? raw as { id: number; name: string };
  logger.debug("criar-contato", `Contato extraído: id=${contato.id} name=${contato.name}`);
  return contato;
}

// Resolve o source_id (wa_id) de um contato numa inbox de WhatsApp a partir dos contact_inboxes
// já existentes. Um mesmo contato pode ter VÁRIOS contact_inboxes na mesma inbox (ex: um wa_id
// numérico real "5562981384100" e um gerado "BR.xxxx"); preferimos o puramente numérico, que é
// o único que o Chatwoot aceita ao criar conversa em inbox WhatsApp sem ambiguidade.
export async function buscarSourceIdWhatsapp(
  accountId: string | number,
  contactId: number,
  inboxId: number,
): Promise<string | null> {
  try {
    const res = await fetchComTimeout(
      `${urlConta(accountId)}/contacts/${contactId}`,
      { method: "GET", headers: headers() },
    );
    if (!res.ok) return null;
    const data = await res.json() as {
      payload?: { contact_inboxes?: Array<{ source_id?: string; inbox?: { id?: number } }> };
    };
    const vinculos = (data.payload?.contact_inboxes ?? []).filter(
      ci => ci.inbox?.id === Number(inboxId) && ci.source_id,
    );
    // Prefere o source_id puramente numérico (wa_id real)
    const numerico = vinculos.find(ci => /^\d{1,20}(-\d{1,20})?$/.test(ci.source_id!));
    return numerico?.source_id ?? vinculos[0]?.source_id ?? null;
  } catch (e) {
    logger.warn("source-id-whatsapp", `Erro ao resolver source_id do contato ${contactId}:`, e);
    return null;
  }
}

export async function vincularContatoInbox(
  accountId: string | number,
  contactId: number,
  inboxId: number,
  sourceId?: string,
): Promise<void> {
  logger.debug("vincular-inbox", `Vinculando contato ${contactId} ao inbox ${inboxId} (account ${accountId})...`);
  const body: Record<string, unknown> = { inbox_id: inboxId };
  if (sourceId) body.source_id = sourceId;
  const res = await fetchComTimeout(
    `${urlConta(accountId)}/contacts/${contactId}/contact_inboxes`,
    { method: "POST", headers: headers(), body: JSON.stringify(body) },
  );
  // Ignorar erro 422 (já vinculado)
  if (res.status === 422) {
    logger.debug("vincular-inbox", `Contato ${contactId} já vinculado ao inbox ${inboxId} (422 ignorado)`);
    return;
  }
  if (!res.ok) {
    const text = await res.text();
    logger.error("vincular-inbox", `Falha ao vincular contato ${contactId} ao inbox ${inboxId}: status=${res.status} body=${text}`);
    throw new Error(`[chatwoot] vincularContatoInbox falhou (${res.status}): ${text}`);
  }
  logger.debug("vincular-inbox", `Contato ${contactId} vinculado ao inbox ${inboxId} com sucesso (status ${res.status})`);
}

export async function criarConversa(
  accountId: string | number,
  dados: { inbox_id: number; contact_id: number; source_id?: string },
): Promise<{ id: number }> {
  logger.debug("criar-conversa", `Criando conversa: contact_id=${dados.contact_id} inbox_id=${dados.inbox_id} account=${accountId}`);

  // Resolve o source_id: usa o fornecido ou busca o wa_id válido dos vínculos existentes.
  // Inboxes WhatsApp exigem source_id numérico válido ao criar conversa — sem ele, o Chatwoot
  // rejeita com 422 quando o contato tem vínculos ambíguos.
  let sourceId = dados.source_id;
  if (!sourceId) {
    sourceId = (await buscarSourceIdWhatsapp(accountId, dados.contact_id, dados.inbox_id)) ?? undefined;
  }

  // Para inboxes WhatsApp o contato precisa estar vinculado antes (com o source_id quando disponível)
  await vincularContatoInbox(accountId, dados.contact_id, dados.inbox_id, sourceId);

  const body = JSON.stringify({
    inbox_id: dados.inbox_id,
    contact_id: dados.contact_id,
    ...(sourceId ? { source_id: sourceId } : {}),
  });
  logger.debug("criar-conversa", `POST /conversations body=${body}`);
  const res = await fetchComTimeout(
    `${urlConta(accountId)}/conversations`,
    { method: "POST", headers: headers(), body },
  );

  if (!res.ok) {
    const text = await res.text();
    logger.error("criar-conversa", `Falha ao criar conversa: status=${res.status} body=${text}`);
    throw new Error(`[chatwoot] criarConversa falhou (${res.status}): ${text}`);
  }
  const result = await res.json() as { id: number };
  logger.debug("criar-conversa", `Conversa criada com sucesso: id=${result.id}`);
  return result;
}

export interface KanbanTaskResumo {
  id: number;
  board_step_id: number;
  title: string;
  description: string | null;
  due_date: string | null;
  date_status: "overdue" | "due_soon" | null;
  created_at?: string;
  step_changed_at?: string;
  conversation_ids: number[];
  conversations: Array<{
    id: number;
    display_id: number;
    status: string;
    inbox: { id: number; name: string };
    contact: { id: number; name: string };
  }>;
}

export async function listarKanbanTasks(
  accountId: string | number,
  boardId: number,
  stepId: number,
  page = 1,
): Promise<KanbanTaskResumo[]> {
  const url = `${urlConta(accountId)}/kanban/tasks?board_id=${boardId}&board_step_id=${stepId}&page=${page}`;
  const res = await fetchComTimeout(url, { method: "GET", headers: headers() });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[chatwoot] listarKanbanTasks falhou (${res.status}): ${text}`);
  }

  const data = await res.json() as { tasks: KanbanTaskResumo[]; meta: { has_more: boolean } };
  return data.tasks ?? [];
}

export async function criarKanbanTask(
  accountId: string | number,
  dados: { board_id: number; board_step_id: number; title: string; description?: string; conversation_id?: number },
): Promise<{ id: number }> {
  const { conversation_id, ...rest } = dados;
  const body = {
    ...rest,
    ...(conversation_id ? { conversation_ids: [conversation_id] } : {}),
  };
  const res = await fetchComTimeout(
    `${urlConta(accountId)}/kanban/tasks`,
    { method: "POST", headers: headers(), body: JSON.stringify(body) },
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[chatwoot] criarKanbanTask falhou (${res.status}): ${text}`);
  }
  return res.json() as Promise<{ id: number }>;
}

export async function removerEtiquetas(
  accountId: string | number,
  conversationId: string | number,
  labelsARemover: string[],
) {
  const conversa = await buscarConversa(accountId, conversationId) as { labels?: string[] };
  const restantes = (conversa.labels ?? []).filter(l => !labelsARemover.includes(l));
  return definirEtiquetas(accountId, conversationId, restantes);
}

// Etiquetas do CONTATO (as de cima, adicionarEtiquetas/removerEtiquetas, são da conversa).
// O POST de labels substitui a lista inteira, por isso lê as atuais e envia a união.
export async function adicionarEtiquetasContato(
  accountId: string | number,
  contactId: string | number,
  labels: string[],
) {
  const url = `${urlConta(accountId)}/contacts/${contactId}/labels`;
  const atual = await fetchComTimeout(url, { method: "GET", headers: headers() });
  if (!atual.ok) {
    const text = await atual.text();
    throw new Error(`[chatwoot] listar etiquetas do contato falhou (${atual.status}): ${text}`);
  }
  const { payload } = await atual.json() as { payload?: string[] };
  const merged = [...new Set([...(payload ?? []), ...labels])];

  const res = await fetchComTimeout(url, { method: "POST", headers: headers(), body: JSON.stringify({ labels: merged }) });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`[chatwoot] adicionarEtiquetasContato falhou (${res.status}): ${text}`);
  }
  return res.json();
}
