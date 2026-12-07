// Limpeza semanal do Chatwoot: encerra (resolve) conversas abertas sem atividade há 30+ dias.
//
// Em 07/12/2026 havia 8.068 conversas abertas — a maioria disparo sem resposta e lead que sumiu —
// e o volume estava pesando o Chatwoot. A limpeza manual daquele dia deixou 924; este job impede
// que acumule de novo.
//
// Encerrar é seguro: CSAT está desligado nas inboxes (nenhuma mensagem sai para o lead), o webhook
// da IA só reage a mensagem RECEBIDA, e se o lead responder o próprio Chatwoot reabre a conversa.
//
// Usa o bulk_actions do Chatwoot (o mesmo do "Resolver" em massa da tela): um POST por lote de
// IDs, processado na fila do próprio servidor no ritmo dele — em vez de milhares de chamadas.

import { env } from "../config/env.ts";
import { fetchComTimeout } from "./fetch-with-timeout.ts";
import { logger } from "./logger.ts";
import { reivindicarAlerta, liberarAlerta } from "../db/alertas.ts";

const SP_OFFSET_MS = -3 * 60 * 60 * 1000; // São Paulo, UTC-3 fixo (ver horario-comercial.ts)
export const DIAS_INATIVIDADE = 30;
const DIA_DA_SEMANA_SP = 1; // segunda-feira
const HORA_SP = 4; // madrugada: menos tráfego no Chatwoot
const TAMANHO_LOTE = 250;
const PAUSA_ENTRE_LOTES_MS = 3_000;
const MAX_PAGINAS = 600; // 25 por página → teto de 15 mil conversas por passada

type ConversaResumo = { id: number; last_activity_at: number };

/** Conversas internas que nunca devem ser encerradas (grupos de aviso da mentoria e do comercial). */
export function conversasProtegidas(): Set<number> {
  return new Set(
    [env.CHATWOOT_ALERT_CONVERSATION_ID, env.CHATWOOT_COMERCIAL_CONVERSATION_ID]
      .map(Number)
      .filter((n) => Number.isFinite(n) && n > 0),
  );
}

/** Puro: IDs das conversas paradas desde antes do corte, fora as protegidas. */
export function selecionarParaEncerrar(
  conversas: ConversaResumo[],
  agoraUnix: number,
  protegidas: Set<number>,
  dias = DIAS_INATIVIDADE,
): number[] {
  const corte = agoraUnix - dias * 86_400;
  return conversas.filter((c) => c.last_activity_at < corte && !protegidas.has(c.id)).map((c) => c.id);
}

/** Puro: chegou a hora da passada desta semana? Devolve a chave de trava (data da segunda) ou null. */
export function chaveDaSemana(agora: Date): string | null {
  const sp = new Date(agora.getTime() + SP_OFFSET_MS);
  if (sp.getUTCDay() !== DIA_DA_SEMANA_SP || sp.getUTCHours() < HORA_SP) return null;
  return `limpeza-conversas:${sp.toISOString().slice(0, 10)}`;
}

function urlConta() {
  return `${env.CHATWOOT_BASE_URL}/api/v1/accounts/${env.CHATWOOT_ACCOUNT_ID}`;
}
const headers = () => ({ "Content-Type": "application/json", api_access_token: env.CHATWOOT_API_TOKEN });

/** Lista as abertas da mais parada para a mais recente e para assim que passa do corte. */
async function listarAbertasParadas(corteUnix: number): Promise<ConversaResumo[]> {
  const out: ConversaResumo[] = [];
  for (let page = 1; page <= MAX_PAGINAS; page++) {
    const res = await fetchComTimeout(
      `${urlConta()}/conversations?status=open&assignee_type=all&sort_by=last_activity_at_asc&page=${page}`,
      { method: "GET", headers: headers() },
    );
    if (!res.ok) throw new Error(`[limpeza] listar conversas falhou (${res.status}): ${await res.text()}`);
    const data = (await res.json()) as { data?: { payload?: ConversaResumo[] } };
    const pagina = data.data?.payload ?? [];
    out.push(...pagina.map((c) => ({ id: c.id, last_activity_at: c.last_activity_at })));
    if (pagina.length === 0 || pagina[pagina.length - 1]!.last_activity_at >= corteUnix) break;
  }
  return out;
}

async function resolverEmLote(ids: number[]): Promise<void> {
  for (let i = 0; i < ids.length; i += TAMANHO_LOTE) {
    const lote = ids.slice(i, i + TAMANHO_LOTE);
    const res = await fetchComTimeout(`${urlConta()}/bulk_actions`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ type: "Conversation", ids: lote, fields: { status: "resolved" } }),
    });
    if (!res.ok) throw new Error(`[limpeza] bulk_actions falhou (${res.status}): ${await res.text()}`);
    if (i + TAMANHO_LOTE < ids.length) await new Promise((r) => setTimeout(r, PAUSA_ENTRE_LOTES_MS));
  }
}

/** Executa a limpeza agora (sem checar dia/trava). Devolve quantas foram enviadas para encerrar. */
export async function encerrarConversasParadas(agora = new Date()): Promise<number> {
  const agoraUnix = Math.floor(agora.getTime() / 1000);
  const corte = agoraUnix - DIAS_INATIVIDADE * 86_400;
  const abertas = await listarAbertasParadas(corte);
  const ids = selecionarParaEncerrar(abertas, agoraUnix, conversasProtegidas());
  if (ids.length > 0) await resolverEmLote(ids);
  logger.info("limpeza-conversas", `${ids.length} conversa(s) parada(s) há ${DIAS_INATIVIDADE}+ dias enviada(s) para encerrar`);
  return ids.length;
}

/** Job: chamado periodicamente; roda uma vez por semana (segunda, a partir das 4h de SP). */
export async function verificarLimpezaConversas(agora = new Date()): Promise<void> {
  if (!env.LIMPEZA_CONVERSAS_ATIVA) return;
  const chave = chaveDaSemana(agora);
  if (!chave) return;
  if (!(await reivindicarAlerta(chave, "", "limpeza-conversas"))) return;
  try {
    await encerrarConversasParadas(agora);
  } catch (e) {
    // Libera a trava para a próxima verificação tentar de novo (resolver de novo é idempotente).
    await liberarAlerta(chave).catch(() => {});
    throw e;
  }
}
