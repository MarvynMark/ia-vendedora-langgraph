import { Elysia } from "elysia";
import { cors } from "@elysiajs/cors";
import { env } from "./config/env.ts";
import { pool } from "./db/pool.ts";
import { encerrarCheckpointer } from "./db/checkpointer.ts";
import { logger } from "./lib/logger.ts";
import { healthRouter } from "./routes/health.ts";
import { setupRouter } from "./routes/setup.ts";
import { webhookRouter } from "./routes/webhook.ts";
import { followupRouter } from "./routes/followup.ts";
import { pagamentoRouter } from "./routes/pagamento.ts";
import { pagamentoTmbRouter } from "./routes/pagamento-tmb.ts";
import { aplicacaoRouter } from "./routes/aplicacao-mentoria.ts";
import { diagnosticoRouter } from "./routes/diagnostico-inicial.ts";
import { leadBlackRouter } from "./routes/lead-black.ts";
import { dashboardRouter } from "./routes/dashboard.ts";
import { registrarMensagemRouter } from "./routes/registrar-mensagem.ts";
import { verificarTemplatesPendentes } from "./lib/verificar-templates.ts";
import { verificarFollowupsPendentes, ETAPAS_RAPIDAS, ETAPAS_MEDIAS, ETAPAS_LENTAS, HORAS_ETAPAS_LENTAS } from "./lib/verificar-followups.ts";
import { verificarIntrosPendentes } from "./lib/intro-pendente.ts";
import { verificarLembretesSessao } from "./lib/lembretes-sessao.ts";
import { agendaConfigurada } from "./services/google-calendar.ts";
import { limparMensagensProcessadas } from "./db/fila.ts";
import { iniciarVarreduraFilaOrfa, recuperarConversasTravadasNoBoot } from "./lib/varredura-fila.ts";
import { recuperarWebhooksPerdidos } from "./lib/webhook-perdido.ts";
import { verificarNoticias } from "./lib/monitor-noticias.ts";
import { monitorNoticiasRouter } from "./routes/monitor-noticias.ts";
import { verificarEditais } from "./lib/monitor-edital.ts";
import { verificarRelatorioDiario } from "./lib/relatorio-comercial.ts";
import { verificarLimpezaConversas } from "./lib/limpeza-conversas.ts";
import { monitorEditalRouter } from "./routes/monitor-edital.ts";
import { obterLogs, obterLogsPagamento } from "./lib/webhook-logger.ts";
import { marcarEncerrando, aguardarDrenar, processamentosAtivos } from "./lib/processamentos-ativos.ts";

const app = new Elysia()
  .use(cors())
  .use(healthRouter)
  .use(setupRouter)
  .use(webhookRouter)
  .use(followupRouter)
  .use(pagamentoRouter)
  .use(pagamentoTmbRouter)
  .use(aplicacaoRouter)
  .use(diagnosticoRouter)
  .use(leadBlackRouter)
  .use(dashboardRouter)
  .use(registrarMensagemRouter)
  .use(monitorNoticiasRouter)
  .use(monitorEditalRouter)
  .get("/webhook/logs", ({ query }) => {
    const limite = Math.min(Number(query.limite ?? 50), 100);
    return obterLogs(limite);
  })
  .get("/webhook/logs-pagamento", ({ query }) => {
    const limite = Math.min(Number(query.limite ?? 50), 50);
    return obterLogsPagamento(limite);
  })
  .listen(env.PORT);

logger.info("server", `Vestigium Agent rodando em http://localhost:${env.PORT}`);

// O fallback de CHATWOOT_COMERCIAL_CONVERSATION_ID evita derrubar o app quando a variável não foi
// configurada — mas manda os avisos de lead pro grupo da mentoria em silêncio, e foi exatamente o
// que aconteceu no deploy de 04/09. Agora o boot diz, alto, onde os avisos vão cair.
if (!process.env["CHATWOOT_COMERCIAL_CONVERSATION_ID"]) {
  logger.warn(
    "server",
    `⚠️ CHATWOOT_COMERCIAL_CONVERSATION_ID não configurada — os avisos de LEAD (IA pausada, lead ` +
      `quente, objeção) vão cair no grupo da mentoria (conversa ${env.CHATWOOT_ALERT_CONVERSATION_ID}), ` +
      `não no grupo do comercial.`,
  );
} else {
  logger.info(
    "server",
    `Avisos de lead → conversa ${env.CHATWOOT_COMERCIAL_CONVERSATION_ID} (comercial); ` +
      `venda/edital/notícias → conversa ${env.CHATWOOT_ALERT_CONVERSATION_ID} (mentoria).`,
  );
}

// Job: verificar leads aguardando template (a cada 60 segundos)
setInterval(async () => {
  try {
    await verificarTemplatesPendentes();
  } catch (e) {
    logger.error("template-timer", "Erro no job de verificação:", e);
  }
}, 60_000);

// Job: verificar follow-ups vencidos e agendar novos, com ritmo por etapa (ver verificar-followups.ts):
// Novo Lead e Aguardando Pagamento a cada 10 min; Primeira mensagem e Conexão a cada 30 min;
// Nutrir 2x por dia (9h e 15h). Cada passada lista o kanban no Chatwoot, então nada de 5 em 5 min.
const followups = async (etapas: number[]) => {
  try {
    await verificarFollowupsPendentes(etapas);
  } catch (e) {
    logger.error("followup-timer", "Erro no job de follow-ups:", e);
  }
};
setInterval(() => void followups(ETAPAS_RAPIDAS), 10 * 60_000);
setInterval(() => void followups(ETAPAS_MEDIAS), 30 * 60_000);
let ultimaPassadaLenta = "";
setInterval(() => {
  const agora = new Date();
  const hora = Number(new Intl.DateTimeFormat("pt-BR", { hour: "numeric", hourCycle: "h23", timeZone: "America/Sao_Paulo" }).format(agora));
  const marca = `${agora.toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" })} ${hora}`;
  if (!HORAS_ETAPAS_LENTAS.includes(hora) || marca === ultimaPassadaLenta) return;
  ultimaPassadaLenta = marca;
  void followups(ETAPAS_LENTAS);
}, 10 * 60_000);

// Job: disparar intros pós-grupo-espera vencidas (a cada 30s; persistidas no banco, sobrevivem a deploy)
setInterval(async () => {
  try {
    await verificarIntrosPendentes();
  } catch (e) {
    logger.error("intro", "Erro no job de intros pendentes:", e);
  }
}, 30_000);

// Job: lembretes da sessão estratégica — 24h antes, 1h antes e encerramento (a cada 5min).
// A cada 5 minutos, e não a cada hora, por causa do lembrete de 1h: a janela dele é de 40 min, e
// um cron horário poderia cair fora dela e pular o lembrete que mais reduz no-show.
// Só roda com a agenda configurada; sem isso é no-op e não custa nada.
if (agendaConfigurada()) {
  logger.info("lembretes-sessao", "Cadência de lembretes ativa (a cada 5min)");
  setInterval(async () => {
    try {
      await verificarLembretesSessao();
    } catch (e) {
      logger.error("lembretes-sessao", "Erro no job de lembretes:", e);
    }
  }, 5 * 60_000);
}

// Job: relatório diário do grupo do comercial — sai uma vez por dia a partir das 8h (trava no
// banco). Só com RELATORIO_COMERCIAL_ATIVO=true; sem a flag é no-op.
setInterval(async () => {
  try {
    await verificarRelatorioDiario();
  } catch (e) {
    logger.error("relatorio-comercial", "Erro no job do relatório diário:", e);
  }
}, 5 * 60_000);

// Job: limpeza semanal do Chatwoot — encerra conversas abertas paradas há 30+ dias. Checa a cada
// 30 min; só age na segunda a partir das 4h (SP), uma vez por semana (trava no banco).
setInterval(async () => {
  try {
    await verificarLimpezaConversas();
  } catch (e) {
    logger.error("limpeza-conversas", "Erro no job de limpeza de conversas:", e);
  }
}, 30 * 60_000);

// Job: limpar dedup de mensagens processadas (a cada 24h)
setInterval(async () => {
  try {
    await limparMensagensProcessadas();
  } catch (e) {
    logger.error("dedup", "Erro ao limpar mensagens_processadas:", e);
  }
}, 24 * 60 * 60_000);

// Job: varredura de fila órfã — recupera atendimentos travados (deploy/crash deixou lock preso e
// a mensagem do lead órfã na fila). Reprocessa via grafo. Roda a cada 3 minutos.
iniciarVarreduraFilaOrfa();

// Job: mensagem de lead que está no Chatwoot mas cujo webhook nunca chegou (03/10, convs 9604 e
// 9614 ficaram sem resposta). Reenvia ao próprio webhook; a dedup dele evita processar duas vezes.
setInterval(() => {
  void recuperarWebhooksPerdidos();
}, 5 * 60_000);

// Rede de segurança de boot: logo após subir (ex.: fim de um redeploy), recupera conversas
// travadas por lock preso cuja última mensagem do lead ficou sem resposta — o gap que a
// varredura de fila não cobre (mensagem já consumida da fila antes do processo morrer).
// Pequeno atraso para o servidor e as dependências estarem prontos.
setTimeout(() => {
  void recuperarConversasTravadasNoBoot().catch((e) =>
    logger.error("recuperacao-boot", "Erro na recuperação de boot:", e),
  );
}, 8_000);

// Job: monitorar sites de notícias e alertar sobre "perito criminal"
if (env.MONITOR_ATIVO) {
  logger.info("monitor-noticias", `Monitor de notícias ativo (intervalo ${env.MONITOR_INTERVALO_MS}ms, termos: "${env.MONITOR_TERMOS}")`);
  setInterval(async () => {
    try {
      await verificarNoticias();
    } catch (e) {
      logger.error("monitor-noticias", "Erro no job de notícias:", e);
    }
  }, env.MONITOR_INTERVALO_MS);
}

// Job: monitorar a API do Cebraspe e avisar o grupo quando o edital do concurso sair
if (env.MONITOR_EDITAL_ATIVO) {
  logger.info("monitor-edital", `Monitor de edital ativo (intervalo ${env.MONITOR_EDITAL_INTERVALO_MS}ms)`);
  setInterval(async () => {
    try {
      await verificarEditais();
    } catch (e) {
      logger.error("monitor-edital", "Erro no job de edital:", e);
    }
  }, env.MONITOR_EDITAL_INTERVALO_MS);
}

// Desligamento gracioso: para de aceitar novos webhooks e espera os turnos em
// andamento terminarem antes de fechar conexões. Evita matar um atendimento no
// meio (lock preso + mensagem do lead órfã) durante um redeploy. O timeout deve
// caber na janela que o orquestrador dá entre SIGTERM e SIGKILL (Coolify: ~30s).
const SHUTDOWN_DRAIN_MS = 25_000;
let desligando = false;
async function shutdown() {
  if (desligando) return; // ignora sinais repetidos
  desligando = true;
  logger.info("server", "Desligando (graceful)...");
  marcarEncerrando();
  const drenou = await aguardarDrenar(SHUTDOWN_DRAIN_MS);
  if (drenou) {
    logger.info("server", "Todos os turnos ativos terminaram — encerrando");
  } else {
    logger.warn("server", `Timeout de dreno (${processamentosAtivos()} turno(s) ainda ativo(s)) — encerrando mesmo assim`);
  }
  await encerrarCheckpointer();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

export type App = typeof app;
