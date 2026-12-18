import { StateGraph, END } from "@langchain/langgraph";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { ChatOpenAI } from "@langchain/openai";
import { HumanMessage, AIMessage } from "@langchain/core/messages";
import { MainAgentState, type MainAgentStateType } from "./state.ts";
import { gerarPromptAgentePrincipal } from "./prompt.ts";
import { gerarPromptAgenteSessao } from "./prompt-sessao.ts";
import { trilhaDoLead, PONTE_PRECO_SESSAO, pareceDesistirDaSessao } from "../../lib/funil-call.ts";
import { agendaConfigurada, buscarSessaoDoTelefone } from "../../services/google-calendar.ts";
import { avisarComercial } from "../../lib/lembretes-sessao.ts";
import { promocaoAtiva, leadVeioDaPromocao, removerLinksDePagamento } from "../../lib/promocao.ts";
import { blackNovembroAtiva, trocarLinksPelaBlack } from "../../lib/black-novembro.ts";
import { removerAnuncioDeEscalacao } from "../../lib/escalonamento-silencioso.ts";
import { iaEstaPausada } from "../../lib/pausa-ia.ts";
import { rotularDia, rotularHora } from "../../config/agenda.ts";
import { env } from "../../config/env.ts";
import { enfileirarMensagem, buscarUltimaMensagem, coletarELimparMensagens } from "../../db/fila.ts";
import { tentarAdquirirLock, liberarLock } from "../../db/lock.ts";
import { buscarHistorico, salvarMensagem, houveAiRecente, falasIaDesde } from "../../db/memoria.ts";
import { vincularTelefoneConversa } from "../../db/midias.ts";

// Intro de reaplicação: a IA falou com o lead há menos que isso → conversa em andamento, sem intro.
const JANELA_CONVERSA_QUENTE_MIN = 12 * 60;
// Oferta mais antiga que isso é conversa que recomeçou: o gate de material volta a valer.
const DIAS_OFERTA_RECENTE = 7;
import { buscarConversa, buscarMensagemPorId, enviarMensagem, enviarArquivo, marcarComoLida, atualizarPresenca, pausaComDigitando, calcularDelayDigitando, limparTextosMidia, obterTextosMidia, blocoDuplicaMidia, blocoNarraEnvioMidia, blocoNarraAcaoInterna, blocoTemFraseProibida, blocoEhNomeDeTool, blocoVazaJargaoInterno, blocoRepeteSaidaRecente, blocoSoEmoji, registrarSaidasRecentes, registrarTextoMidiaNaoEnviado, atualizarKanbanTask, avisarGrupo } from "../../services/chatwoot.ts";
import { temPrecoDePlano, temLinkDePagamento, conferirFormaDePagamento, ROTULO_PLANO } from "../../lib/planos.ts";
import { instrucaoEtapaRoteiro } from "../../lib/etapa-roteiro.ts";
import { blocoIntroduzSegundoPlano, blocoPerguntaEscolhaDeCardapio, iniciarTurnoDePreco } from "../../lib/trava-preco.ts";
import { delayInicialMs, RE_LINK_ENVIADO } from "../../lib/delays-followup.ts";
import { proximoHorarioComercial } from "../../lib/horario-comercial.ts";
import { ehMedicoLead } from "../../lib/medico.ts";
import { descobertaMaterialFeita, materialDeclaradoPeloLead, situacaoDescoberta, descobertaSituacaoFeita, PERGUNTA_DESCOBERTA_MATERIAL, PERGUNTA_DESCOBERTA_SITUACAO } from "../../lib/gate-material.ts";
import { respostaIgnoraOLead, instrucaoReescrita } from "../../lib/eco.ts";
import { temMarcadorDoRoteiro, marcadoresDoRoteiro, removerMarcadoresDoRoteiro, instrucaoPreencherMarcadores } from "../../lib/placeholder.ts";
import {
  negaElegibilidadePorGraduacao,
  RESPOSTA_ELEGIBILIDADE,
  formacaoDoLead,
  motivoBloqueioSessao,
  convidaParaSessao,
  RESPOSTA_INELEGIVEL,
} from "../../lib/elegibilidade.ts";
import { classificarObjecao, montarAlertaObjecao } from "../../lib/objecoes.ts";
import { reivindicarAlerta, liberarAlerta, chaveObjecao } from "../../db/alertas.ts";
import { criarNotaAtendente } from "../../lib/nota-atendente.ts";
import { montarOutputDoTurno } from "./output.ts";
import { gerarAudioTts } from "../../services/elevenlabs.ts";
import { formatarSsml as formatarSsmlFn, formatarTexto as formatarTextoFn, dividirMensagem, dividirEmFrases, agruparAteLimite, MAX_BOLHAS_POR_TURNO } from "../../lib/response-formatter.ts";
import { criarToolsAgenteVestigium } from "../../tools/factory.ts";
import { escalarParaHumano } from "../../tools/escalar-humano.ts";
import { enviarVideoPlataforma } from "../../tools/enviar-video.ts";
import { enviarImagemEntregaveis } from "../../tools/enviar-imagem-entregaveis.ts";
import { enviarAudioWalker } from "../../tools/enviar-audio-walker.ts";
import { obterCheckpointer } from "../../db/checkpointer.ts";
import { logger } from "../../lib/logger.ts";
import { criarLangfuseHandler, finalizarLangfuseHandler } from "../../lib/langfuse.ts";
import { normalizarPedidoDeLink } from "../../lib/pedido-link.ts";

// --- Nós do grafo ---

async function enfileirar(state: MainAgentStateType) {
  logger.info("main-agent", "enfileirar:", state.idMensagem);
  await enfileirarMensagem(
    state.idMensagem,
    state.telefone,
    state.mensagemProcessada,
    state.timestamp,
  );
  return {};
}

async function esperarDebounce(_state: MainAgentStateType) {
  logger.info("main-agent", "esperando debounce...");
  await new Promise((resolve) => setTimeout(resolve, env.DEBOUNCE_DELAY_MS));
  return {};
}

async function verificarStale(state: MainAgentStateType) {
  const ultima = await buscarUltimaMensagem(state.telefone);
  const stale = ultima ? ultima.idMensagem !== state.idMensagem : false;
  logger.info("main-agent", "verificarStale:", stale);
  return { stale };
}

function chaveLock(state: MainAgentStateType) {
  return `${state.idInbox}_${state.telefone}`;
}

async function tentarLockNo(state: MainAgentStateType) {
  const lockTentativas = (state.lockTentativas ?? 0) + 1;
  const adquirido = await tentarAdquirirLock(chaveLock(state));
  logger.info("main-agent", "tentarLock:", { adquirido, tentativa: lockTentativas });
  if (adquirido) {
    try { await marcarComoLida(state.idConta, state.idConversa); } catch (e) { logger.warn("main-agent", "marcarComoLida:", e); }
  }
  return { locked: !adquirido, lockTentativas };
}

async function esperarRetry(_state: MainAgentStateType) {
  logger.info("main-agent", "esperando retry do lock...");
  await new Promise((resolve) => setTimeout(resolve, env.LOCK_RETRY_DELAY_MS));
  return {};
}

async function buscarReferenciada(state: MainAgentStateType) {
  if (!state.idMensagemReferenciada) {
    return { mensagemReferenciada: null };
  }
  try {
    logger.info("main-agent", "buscando mensagem referenciada:", state.idMensagemReferenciada);
    const conteudo = await buscarMensagemPorId(
      state.idConta,
      state.idConversa,
      state.idMensagemReferenciada,
    );
    return { mensagemReferenciada: conteudo };
  } catch (e) {
    logger.error("main-agent", "buscarReferenciada erro:", e);
    return { mensagemReferenciada: null, erroFatal: true };
  }
}

export async function coletarMensagens(state: MainAgentStateType) {
  try {
    logger.info("main-agent", "coletando mensagens da fila para:", state.telefone);
    const mensagensAgregadas = await coletarELimparMensagens(state.telefone);
    logger.info("main-agent", "mensagens coletadas:", { length: mensagensAgregadas.length, preview: mensagensAgregadas.substring(0, 200) });
    return { mensagensAgregadas };
  } catch (e) {
    logger.error("main-agent", "coletarMensagens erro:", e);
    return { mensagensAgregadas: "", erroFatal: true };
  }
}

// Guarda determinística de mídia: o LLM às vezes NARRA que enviou o vídeo (5B) ou a imagem de
// entregáveis (5C) sem chamar a tool correspondente — nesses casos a mídia nunca chega ao lead
// (comportamento observado na conversa 3433). Aqui detectamos a frase de confirmação SEM o tool
// call e enviamos a mídia deterministicamente, antes do texto de confirmação ir para o WhatsApp.
// O dedupe interno das tools (Set por conversa) evita envio duplicado.
// Devolve o texto que ainda falta enviar: quando a guarda manda um áudio, o trecho da resposta até
// o anúncio ("...Vou te mandar um áudio que explica isso.") vai ANTES dele, como mensagem_antes.
async function garantirMidiaEntregue(
  output: string,
  preambulos: string[],
  toolsChamadas: Set<string>,
  idConta: string,
  idConversa: string,
): Promise<{ restante: string; enviadoAntes: string[] }> {
  const txt = [output, ...preambulos].join("\n").toLowerCase();
  let restante = output;
  const enviadoAntes: string[] = [];

  // Imagem de entregáveis (5C): "esses são (todos) os entregáveis" = IA acha que já mostrou a imagem
  const confirmouEntregaveis = /esses s[ãa]o (todos )?os entreg[áa]veis/.test(txt);
  if (confirmouEntregaveis && !toolsChamadas.has("Enviar_imagem_entregaveis")) {
    logger.warn("main-agent", "Guarda de mídia: IA confirmou entregáveis sem chamar a tool — enviando imagem deterministicamente");
    try {
      await enviarImagemEntregaveis(idConta, idConversa);
    } catch (e) {
      logger.error("main-agent", "garantirMidiaEntregue (imagem) erro:", e);
    }
  }

  // Imagem de entregáveis (5C), ANÚNCIO: "deixa eu te mostrar tudo que tá incluso, vou te mandar uma
  // imagem e já te explico" é o mensagem_antes da tool — o modelo às vezes escreve essa frase como
  // resposta e NÃO chama a tool. A frase pós-envio acima não pega esse caso: a lead ficou esperando
  // a imagem que nunca veio e a conversa morreu ali (conv 19494, 18/12/2026, médica com investe-sim).
  // Mesmo esquema do áudio: o texto até o anúncio sai antes, como mensagem_antes da imagem.
  if (
    !confirmouEntregaveis &&
    RE_ANUNCIO_IMAGEM.test(txt) &&
    !toolsChamadas.has("Enviar_imagem_entregaveis")
  ) {
    logger.warn("main-agent", "Guarda de mídia: IA anunciou a imagem de entregáveis sem chamar a tool — enviando deterministicamente");
    const { antes, depois } = dividirNoAnuncio(restante, [RE_ANUNCIO_IMAGEM]);
    try {
      const resultado = await enviarImagemEntregaveis(idConta, idConversa, antes || undefined);
      // Se a imagem já tinha saído antes, a tool não envia o mensagem_antes: o texto fica no restante.
      if (antes && !resultado.startsWith("Imagem já enviada")) {
        restante = depois;
        enviadoAntes.push(antes);
      }
    } catch (e) {
      logger.error("main-agent", "garantirMidiaEntregue (anúncio da imagem) erro:", e);
    }
  }

  // Vídeo da plataforma (5B): frases pós-envio ("acabei de te enviar o vídeo", "assim que assistir o vídeo")
  const confirmouVideo =
    /(acabei de te enviar|te enviei|assim que.{0,20}assistir).{0,40}v[ií]deo/.test(txt) ||
    /v[ií]deo.{0,40}assim que.{0,20}assistir/.test(txt);
  if (confirmouVideo && !toolsChamadas.has("Enviar_video_plataforma")) {
    logger.warn("main-agent", "Guarda de mídia: IA confirmou vídeo sem chamar a tool — enviando vídeo deterministicamente");
    try {
      await enviarVideoPlataforma(idConta, idConversa);
    } catch (e) {
      logger.error("main-agent", "garantirMidiaEntregue (vídeo) erro:", e);
    }
  }

  // Áudios do Walker: a IA escreve "vou te mandar um áudio" (1) / "outro áudio" (2) logo antes de
  // enviá-lo. Se narrou sem chamar a tool, o áudio nunca chegaria — enviamos deterministicamente.
  // O texto até o anúncio sai ANTES do áudio: mandar o áudio aqui e o texto depois, no envio
  // normal, fazia o áudio chegar antes da frase que o apresenta (conv 9614, 03/10 18:43).
  const anunciouAudio2 = RE_ANUNCIO_AUDIO_2.test(txt);
  const audiosAnunciados: Array<[1 | 2, boolean]> = [
    [2, anunciouAudio2],
    [1, !anunciouAudio2 && RE_ANUNCIO_AUDIO_1.test(txt)],
  ];
  for (const [numero, anunciou] of audiosAnunciados) {
    if (!anunciou || toolsChamadas.has(`Enviar_audio_walker_${numero}`)) continue;
    logger.warn("main-agent", `Guarda de mídia: IA anunciou áudio ${numero} sem chamar a tool — enviando áudio deterministicamente`);
    const { antes, depois } = dividirNoAnuncioDeAudio(restante);
    try {
      await enviarAudioWalker(numero, idConta, idConversa, antes || undefined);
      if (antes) {
        restante = depois;
        enviadoAntes.push(antes);
      }
    } catch (e) {
      logger.error("main-agent", `garantirMidiaEntregue (áudio ${numero}) erro:`, e);
    }
  }

  // O LLM às vezes escreve o NOME da tool de mídia como texto ("Enviar_audio_walker_2") em vez de
  // chamá-la (conversa 4154), então a mídia nunca chega. Se o nome aparece e a tool não foi
  // chamada, dispara deterministicamente. O dedupe interno de cada tool evita envio duplicado.
  const midiasPorNome: Array<[RegExp, string, () => Promise<unknown>]> = [
    [/enviar_audio_walker_1/, "Enviar_audio_walker_1", () => enviarAudioWalker(1, idConta, idConversa)],
    [/enviar_audio_walker_2/, "Enviar_audio_walker_2", () => enviarAudioWalker(2, idConta, idConversa)],
    [/enviar_video_plataforma/, "Enviar_video_plataforma", () => enviarVideoPlataforma(idConta, idConversa)],
    [/enviar_imagem_entregaveis/, "Enviar_imagem_entregaveis", () => enviarImagemEntregaveis(idConta, idConversa)],
  ];
  for (const [re, nome, enviar] of midiasPorNome) {
    if (re.test(txt) && !toolsChamadas.has(nome)) {
      logger.warn("main-agent", `Guarda de mídia: nome da tool ${nome} vazou como texto sem chamada — enviando deterministicamente`);
      try {
        await enviar();
      } catch (e) {
        logger.error("main-agent", `garantirMidiaEntregue (${nome}) erro:`, e);
      }
    }
  }
  return { restante, enviadoAntes };
}

const RE_ANUNCIO_AUDIO_1 = /vou te (mandar|enviar|passar) (um )?[áa]udio/i;
const RE_ANUNCIO_AUDIO_2 = /vou te (mandar|enviar|passar) (um )?outro [áa]udio/i;

/**
 * Separa a resposta no fim da frase que anuncia o áudio: `antes` vai como mensagem_antes (antes do
 * áudio), `depois` segue no envio normal. Sem anúncio no texto, tudo fica em `depois`.
 */
export function dividirNoAnuncioDeAudio(texto: string): { antes: string; depois: string } {
  return dividirNoAnuncio(texto, [RE_ANUNCIO_AUDIO_2, RE_ANUNCIO_AUDIO_1]);
}

// Anúncio da imagem de entregáveis: a frase do roteiro (mensagem_antes da tool) e variações.
export const RE_ANUNCIO_IMAGEM =
  /vou te (mandar|enviar|mostrar) (uma |a )?imagem|te mostrar (tudo )?(o )?que (t[áa]|est[áa]) inclus[oa]/i;

/** Separa o texto no fim da frase que contém o primeiro anúncio encontrado (na ordem dada). */
export function dividirNoAnuncio(texto: string, anuncios: RegExp[]): { antes: string; depois: string } {
  let m: RegExpExecArray | null = null;
  for (const re of anuncios) {
    m = re.exec(texto);
    if (m) break;
  }
  if (!m) return { antes: "", depois: texto };
  const resto = texto.slice(m.index);
  const fim = resto.search(/[.!?…](\s|$)/);
  const corte = fim === -1 ? texto.length : m.index + fim + 1;
  return { antes: texto.slice(0, corte).trim(), depois: texto.slice(corte).trim() };
}

// Etapas do funil de onde o card AINDA pode avançar para "Aguardando Pagamento". Ficar de fora
// significa "não mexe": Aguardando Pagamento (já lá), Ganho, Perdido e Nutrir.
const STEPS_ANTES_DO_PAGAMENTO = [1, 7, 10];

// Reescreve a linha "👤 - Descrição: <status>" do card preservando o resto da descrição (formato
// de 3 linhas definido no prompt). Se a linha não existir, acrescenta ao fim.
export function comStatusNaDescricao(descricao: string, status: string): string {
  const d = (descricao ?? "").trimEnd();
  const RE_LINHA_STATUS = /^(.*Descri[çc][ãa]o:\s*).*$/im;
  if (RE_LINHA_STATUS.test(d)) return d.replace(RE_LINHA_STATUS, `$1${status}`);
  return d ? `${d}\n👤 - Descrição: ${status}` : `👤 - Descrição: ${status}`;
}

// Etapa nova = sequência de follow-up nova. O webhook do Kanban (routes/followup.ts) também zera,
// mas aqui a descrição é regravada a partir da tarefa do início do turno e levava o contador da
// etapa anterior junto: na conv 3086 (05/10/2026) o card entrou em Aguardando Pagamento com
// "Follow-ups: 4", a sequência pós-preço (3 toques) foi direto pro encerramento 1h20 depois do
// pitch e o lead respondeu "não adianta botar pressão".
export function zerarContadorFollowups(descricao: string): string {
  return descricao.replace(/🔁\s*-\s*Follow-ups:\s*\d+/i, "🔁 - Follow-ups: 0");
}

// Move o card para "Aguardando Pagamento" quando o preço é apresentado. Ver o comentário no
// ponto de chamada (dentro de executarAgente) para o porquê de isto não poder ficar com o LLM.
export async function moverParaAguardandoPagamento(
  idConta: string,
  tarefa: Record<string, unknown>,
  etapas: Array<{ id: number; name: string }>,
  linkEnviado: boolean,
): Promise<void> {
  const stepAtual = Number(tarefa["board_step_id"] ?? 0);
  const stepPagamento = etapas.find(s => /aguardando\s*pagamento/i.test(s.name));
  const taskId = tarefa["id"];
  if (!stepPagamento || !taskId) return;
  // Card JÁ em Aguardando Pagamento: a única atualização que ainda faz sentido é promover o
  // status para "link enviado" quando o link realmente saiu neste turno — é o que troca a
  // cadência pós-preço (1h) pela de lembrete (20min). Como o marcador saiu das mãos do LLM
  // (ver a sanitização em tools/atualizar-tarefa.ts), sem esta porta ninguém o escreveria.
  const jaEmPagamento = stepAtual === stepPagamento.id;
  if (!STEPS_ANTES_DO_PAGAMENTO.includes(stepAtual) && !jaEmPagamento) return;
  if (jaEmPagamento && (!linkEnviado || RE_LINK_ENVIADO.test(String(tarefa["description"] ?? "")))) return;
  // "link enviado" é o que separa, no follow-up, a sequência de LEMBRETE (link na mão, falta
  // pagar) da sequência PÓS-PREÇO (viu o preço e sumiu — a que leva o áudio do Walker).
  const status = linkEnviado ? "link enviado" : "em negociação";
  try {
    // Reagendar é obrigatório ao mudar de etapa: sem isso o card entra na nova cadência com o
    // prazo antigo (quase sempre vencido) e o cron dispara o primeiro toque no ciclo seguinte —
    // foi o que pôs a abertura e o follow-up no mesmo minuto na conv 6900.
    const descricaoComStatus = comStatusNaDescricao(String(tarefa["description"] ?? ""), status);
    // Só zera ao ENTRAR na etapa; promover para "link enviado" dentro dela mantém a contagem.
    const descricaoNova = jaEmPagamento ? descricaoComStatus : zerarContadorFollowups(descricaoComStatus);
    await atualizarKanbanTask(idConta, taskId as number, {
      board_step_id: stepPagamento.id,
      description: descricaoNova,
      due_date: proximoHorarioComercial(new Date(), delayInicialMs(stepPagamento.name, descricaoNova)).toISOString(),
    });
    // reflete no turno atual
    tarefa["board_step_id"] = stepPagamento.id;
    tarefa["description"] = descricaoNova;
    logger.info("main-agent", `Card ${taskId} em Aguardando Pagamento com status "${status}" (preço apresentado; estava em step ${stepAtual})`);
  } catch (e) {
    logger.warn("main-agent", "Falha ao mover card p/ Aguardando Pagamento (guard determinístico):", e);
  }
}

// Desfaz a ida prematura para "Aguardando Pagamento". O prompt manda o LLM mover o card ANTES de
// enviar o preço, então quando um gate bloqueia o preço depois disso (na conv 6987 o gate de
// material trocou o pitch pela pergunta de descoberta) o card fica numa etapa que a conversa
// nunca alcançou — e a lead entra na cadência de recuperação de quem viu o valor e sumiu.
//
// Só desfaz o que ESTE turno fez: um card que já estava em Aguardando Pagamento antes pode estar
// em negociação legítima ou ter sido movido à mão pela equipe.
export async function desfazerPagamentoPrematuro(
  idConta: string,
  tarefa: Record<string, unknown>,
  etapas: Array<{ id: number; name: string }>,
  stepAntesDoTurno: number,
): Promise<void> {
  const stepPagamento = etapas.find(s => /aguardando\s*pagamento/i.test(s.name));
  const stepConexao = etapas.find(s => /conex/i.test(s.name));
  const taskId = tarefa["id"];
  if (!stepPagamento || !stepConexao || !taskId) return;
  if (Number(tarefa["board_step_id"] ?? 0) !== stepPagamento.id) return;
  if (stepAntesDoTurno === stepPagamento.id) return;
  try {
    const descricaoNova = zerarContadorFollowups(comStatusNaDescricao(String(tarefa["description"] ?? ""), "qualificando"));
    await atualizarKanbanTask(idConta, taskId as number, {
      board_step_id: stepConexao.id,
      description: descricaoNova,
      due_date: proximoHorarioComercial(new Date(), delayInicialMs(stepConexao.name, descricaoNova)).toISOString(),
    });
    tarefa["board_step_id"] = stepConexao.id;
    tarefa["description"] = descricaoNova;
    logger.warn("main-agent", `Card ${taskId} voltou para Conexão: foi movido p/ Aguardando Pagamento neste turno mas nenhum preço saiu`);
  } catch (e) {
    logger.warn("main-agent", "Falha ao desfazer ida prematura p/ Aguardando Pagamento:", e);
  }
}

async function executarAgente(state: MainAgentStateType) {
  logger.info("main-agent", "executando agente IA...");

  // Zera o registro de textos de mídia deste turno (as tools de áudio o preenchem ao enviar o
  // mensagem_antes, e o envio do output filtra blocos que dupliquem esse texto)
  limparTextosMidia(state.idConversa);
  // A trava de mídia (db/midias.ts) confere o histórico do lead, que é chaveado pelo telefone.
  vincularTelefoneConversa(state.idConversa, state.telefone);

  const tarefa = state.tarefa ?? {};
  const board = tarefa["board"] as { steps?: Array<{ id: number; name: string }> } | undefined;
  const etapas = board?.steps ?? [];
  const etapasDescricao = etapas.map(s => `${s.name}: ${s.id}`).join("\n") || "(não disponível)";

  const dataHoraAtual = new Date().toLocaleString("pt-BR", {
    dateStyle: "full",
    timeStyle: "long",
    timeZone: env.TZ,
  });

  // Carregar histórico antes de montar o system prompt para poder injetar contexto de continuação
  const historico = await buscarHistorico(state.telefone, 50);
  // Snapshot do que a IA já disse: consultado pelas tools de mídia antes de enviar o
  // mensagem_antes, para não repetir uma frase já mandada em turnos anteriores (conv 5525).
  // Precisa acontecer ANTES de qualquer tool rodar (limparTextosMidia já passou, na linha ~173).
  registrarSaidasRecentes(
    state.idConversa,
    historico.filter((m) => m.type === "ai").map((m) => m.content),
  );
  const mensagensHistorico = historico
    .map((m) => {
      if (m.type === "human") {
        return new HumanMessage(m.content);
      }
      return new AIMessage(m.content);
    })
    .filter((m) => {
      // Filtrar mensagens SISTEMA do histórico: o LLM não deve ver "Apresente-se" em conversas já iniciadas
      if (m._getType() !== "human") return true;
      const content = typeof m.content === "string" ? m.content : "";
      return !content.startsWith("[SISTEMA:");
    });

  const temHistoricoAI = mensagensHistorico.some(m => m._getType() === "ai");

  // GUARD DETERMINÍSTICO — mover pra Conexão quando o lead engaja.
  // O prompt manda mover o card pra "Conexão" na 1ª resposta substantiva do lead, mas o LLM
  // não obedece de forma confiável: o Atualizar_tarefa é uma ação silenciosa que ele dropa no
  // meio do pitch (chama uma vez no início e não avança mais). Resultado: leads engajados ficam
  // presos em "Primeira mensagem" sem NENHUM follow-up (conv 4811 Maikon e ~150 outros). Aqui
  // garantimos em CÓDIGO: se a conversa já começou (a IA já falou → o lead está respondendo ao
  // pitch), a mensagem é real (não SISTEMA) e o card ainda está em Novo Lead(1)/Primeira msg(7),
  // move pra Conexão. Só AVANÇA (1/7 → Conexão); nunca regride (não toca em etapas posteriores).
  const msgLeadAtual = state.mensagensAgregadas || state.mensagemProcessada;
  const stepAtualCard = Number((tarefa as Record<string, unknown>)["board_step_id"] ?? 0);
  if (temHistoricoAI && !msgLeadAtual.startsWith("[SISTEMA:") && (stepAtualCard === 1 || stepAtualCard === 7)) {
    const stepConexao = etapas.find(s => /conex/i.test(s.name));
    const taskId = (tarefa as Record<string, unknown>)["id"];
    if (stepConexao && taskId) {
      try {
        await atualizarKanbanTask(state.idConta, taskId as number, {
          board_step_id: stepConexao.id,
          due_date: proximoHorarioComercial(new Date(), delayInicialMs(stepConexao.name)).toISOString(),
        });
        (tarefa as Record<string, unknown>)["board_step_id"] = stepConexao.id; // reflete no turno atual
        logger.info("main-agent", `Card ${taskId} movido p/ Conexão (lead engajou; estava em step ${stepAtualCard})`);
      } catch (e) {
        logger.warn("main-agent", "Falha ao mover card p/ Conexão (guard determinístico):", e);
      }
    }
  }

  // ESCOLHA DA TRILHA — a única linha que separa o funil de sempre do funil de sessão estratégica.
  // Com FUNIL_CALL="off" (default) isto devolve sempre a trilha antiga e nada muda em produção.
  // Ver lib/funil-call.ts: quem já ouviu preço nesta conversa NUNCA é movido de trilha no meio.
  const trilha = trilhaDoLead({
    etiquetas: state.etiquetas,
    ofertaJaApresentada: historico.some((m) => m.type === "ai" && (temPrecoDePlano(m.content ?? "") || temLinkDePagamento(m.content ?? ""))),
  });
  const gerarPrompt = trilha === "sessao" ? gerarPromptAgenteSessao : gerarPromptAgentePrincipal;

  // GATE DE NÍVEL SUPERIOR EM CÓDIGO — sem graduação (nem cursando) não vai para a sessão. O
  // prompt já dizia isso e o modelo passou por cima (conv 7297). Decidido aqui, uma vez, e usado
  // em dois lugares: a tool de agenda recusa marcar, e o convite é substituído na saída.
  const bloqueioSessao = trilha === "sessao"
    ? motivoBloqueioSessao(
        formacaoDoLead(state.atributosContato, state.dadosFormulario),
        [...historico.filter((m) => m.type === "human").map((m) => m.content ?? ""), state.mensagensAgregadas || state.mensagemProcessada || ""],
      )
    : null;

  let systemPrompt = gerarPrompt({
    tarefa,
    etapasDescricao,
    dataHoraAtual,
    dadosFormulario: state.dadosFormulario,
    atributosContato: state.atributosContato,
    nomeLead: state.nome,
    etiquetas: state.etiquetas,
  });

  // Injetar no system prompt quando a conversa já está em andamento
  // (mais autoritativo que injeção no userMessage — o LLM prioriza system prompt)
  if (temHistoricoAI) {
    systemPrompt = systemPrompt + `\n\n⚠️ INSTRUÇÃO CRÍTICA: Esta conversa JÁ está em andamento. Você JÁ se apresentou e provavelmente já avançou no roteiro (reação inicial, áudios, vídeo, imagem). NÃO repita NENHUMA etapa que já fez: não reapresente, não refaça a reação da Mensagem 2, não reofereça nem prometa "reenviar" um áudio/vídeo/imagem que já mandou (cada mídia vai UMA vez só na conversa). Apenas responda ao que o lead acabou de escrever, continuando do ponto atual. Se o lead questionar se é automático/bot ou disser algo como "deixa pra lá", responda com naturalidade e brevidade e NÃO reinicie o roteiro.\n\n⚠️ VOZ (1ª PESSOA — OBRIGATÓRIO): mensagens ANTIGAS desta conversa podem ter sido escritas numa persona ANTIGA — ex.: "aqui é o Gusthavo, da equipe do Perito Walker" ou falando do Walker em 3ª pessoa ("o Walker monta", "aulas do Walker", "o Walker adapta o conteúdo", "acesso direto ao Perito Walker"). IGNORE completamente esse formato antigo. VOCÊ É O WALKER, sempre em 1ª pessoa: "eu monto", "meu método", "minha mentoria", "comigo", "eu adapto o conteúdo". NUNCA se refira ao Walker como se fosse outra pessoa nem à "equipe do Walker", mesmo que o histórico faça isso. A partir de agora a voz é 100% Walker falando com o lead.`;
  }
  // Etapa do roteiro pelo que já saiu (lib/etapa-roteiro.ts): sobrevive ao texto descartado quando o
  // lead fala no meio do turno (conv 9909, a oferta do vídeo se perdeu e o vídeo nunca saiu).
  if (trilha !== "sessao") systemPrompt += instrucaoEtapaRoteiro(historico);

  // SESSÃO EM RISCO — o lead com sessão marcada avisa que não vem (conv 7399). O prompt geral já
  // manda remarcar/cancelar pela tool, mas o modelo respondeu "me avisa depois" e deixou o evento
  // de pé. Aqui a instrução vai para ESTE turno, com o horário na frente dele; e no fim do turno,
  // se a tool não tiver sido chamada, o comercial é avisado (ver abaixo).
  const mensagemDoTurno = state.mensagensAgregadas || state.mensagemProcessada || "";
  let sessaoEmRisco: { inicio: Date } | null = null;
  if (trilha === "sessao" && agendaConfigurada() && pareceDesistirDaSessao(mensagemDoTurno)) {
    try {
      const achado = await buscarSessaoDoTelefone(state.telefone);
      const inicioIso = achado?.evento.start?.dateTime;
      if (inicioIso) sessaoEmRisco = { inicio: new Date(inicioIso) };
    } catch (e) {
      logger.error("main-agent", "Falha ao consultar sessão do lead para a triagem de desistência", e);
    }
  }
  if (sessaoEmRisco) {
    const quando = `${rotularDia(sessaoEmRisco.inicio)} às ${rotularHora(sessaoEmRisco.inicio)}`;
    systemPrompt += `\n\n⚠️ SESSÃO MARCADA EM RISCO: este lead tem sessão ${quando} e a mensagem dele parece cancelamento ou pedido de remarcação. ANTES de responder, chame Agendar_sessao: "remarcar" se ele indicou período ou horário novo; "cancelar" se ele disse que avisa depois, não sabe quando, ou simplesmente não vem. É PROIBIDO responder "me avisa quando puder" deixando a sessão marcada: o lembrete de 1h sairia com link e a agenda ficaria reservada para ninguém. Depois de cancelar, deixe a porta aberta em UMA frase e pergunte se ele já tem ideia de quando consegue.`;
  }

  const tools = criarToolsAgenteVestigium({
    idMensagem: state.idMensagem,
    idConta: state.idConta,
    idConversa: state.idConversa,
    idContato: state.idContato,
    idInbox: state.idInbox,
    telefone: state.telefone,
    nome: state.nome,
    mensagem: state.mensagensAgregadas || state.mensagemProcessada,
    tarefa,
    trilha,
    ...(bloqueioSessao ? { bloqueioSessao } : {}),
    promocao: trilha === "antigo" && promocaoAtiva() && !ehMedicoLead({ etiquetas: state.etiquetas, dadosFormulario: state.dadosFormulario, atributosContato: state.atributosContato }),
    // Abertura disparada pelo cron da intro: só a Mensagem 1, sem mídia (conv 9476).
    semMidia: String(state.idMensagem).startsWith("intro_"),
    falasIaAnteriores: historico.filter((m) => m.type === "ai").map((m) => m.content ?? ""),
  });

  const model = new ChatOpenAI({
    modelName: env.OPENAI_MODEL,
    openAIApiKey: env.OPENAI_API_KEY,
    temperature: 0.3,
  });

  const agent = createReactAgent({
    llm: model,
    tools,
    prompt: systemPrompt,
  });

  // Montar user message
  let userMessage = state.mensagensAgregadas || state.mensagemProcessada;
  if (state.mensagemReferenciada) {
    userMessage = `<mensagem-referenciada>\n${state.mensagemReferenciada}\n</mensagem-referenciada>\n\n${userMessage}`;
  }

  // Bloquear a intro (trigger SISTEMA) só se a conversa está QUENTE: cobre dois timers disparando
  // juntos (o segundo é descartado após o primeiro salvar no histórico) e o lead que pede o grupo
  // de novo no meio de uma conversa. Histórico ANTIGO não bloqueia: antes qualquer fala da IA
  // bastava, e quem reaplicava dias depois ficava só com o link do grupo, sem intro nenhuma (conv
  // 3086: a única "fala" era o template de massa do Dia do Cliente, 14 dias antes). Com histórico
  // antigo a instrução da intro já manda dar as boas-vindas de volta e retomar.
  const mensagemOriginal = state.mensagensAgregadas || state.mensagemProcessada;
  if (temHistoricoAI && mensagemOriginal.startsWith("[SISTEMA:") && (await houveAiRecente(state.telefone, JANELA_CONVERSA_QUENTE_MIN))) {
    logger.info("main-agent", "Trigger SISTEMA ignorado: a IA falou com o lead nas últimas horas, pulando apresentação duplicada");
    return { outputAgente: "" };
  }

  const messages = [
    ...mensagensHistorico,
    new HumanMessage(userMessage),
  ];

  // Etapa do card ANTES de o agente rodar (já com o guard de Conexão aplicado). Serve ao
  // desfazerPagamentoPrematuro: só voltamos atrás no que este turno mexeu.
  const stepAntesDoTurno = Number((tarefa as Record<string, unknown>)["board_step_id"] ?? 0);

  logger.info("main-agent", ">>> Chamando LLM", {
    historicoLen: mensagensHistorico.length,
    userMessage: userMessage.substring(0, 200),
    model: env.OPENAI_MODEL,
    toolCount: tools.length,
  });

  const langfuseHandler = criarLangfuseHandler("main-agent", {
    sessionId: state.telefone,
    userId: state.telefone,
    metadata: { idConversa: state.idConversa, idContato: state.idContato, nome: state.nome },
    tags: ["main-agent"],
  });

  try {
    const resultado = await agent.invoke(
      { messages },
      langfuseHandler ? { callbacks: [langfuseHandler] } : undefined,
    );
    const msgs = resultado.messages ?? [];
    // Pegar apenas mensagens NOVAS (geradas pelo agente), ignorando o histórico passado como input
    // Sem isso, respostas anteriores do AI são re-concatenadas no output, causando snowball
    const newMsgs = msgs.slice(messages.length);
    // Descarta o `content` que acompanha tool_call de MÍDIA: a tool já mandou esse texto ao lead
    // pelo mensagem_antes, e repeti-lo aqui era a duplicação da conv 5385. Ver output.ts.
    const { output, preambulosDescartados, mensagensAntes } = montarOutputDoTurno(newMsgs as never);

    if (preambulosDescartados.length > 0) {
      logger.warn("main-agent", "Preâmbulo de tool de mídia descartado (duplicaria o mensagem_antes)", {
        idConversa: state.idConversa,
        preambulos: preambulosDescartados.map(p => p.slice(0, 120)),
      });
    }

    // Rede de segurança: registra o mensagem_antes no filtro mesmo quando a tool retornou cedo
    // pelo dedupe (mídia já enviada) e portanto não chamou registrarTextoMidia.
    for (const t of mensagensAntes) registrarTextoMidiaNaoEnviado(state.idConversa, t);

    // Salvar user message no histórico (não salvar mensagens SISTEMA — elas confundem o LLM ao reaparecer)
    if (!mensagemOriginal.startsWith("[SISTEMA:")) {
      await salvarMensagem(state.telefone, {
        type: "human",
        content: userMessage,
        tool_calls: [],
        additional_kwargs: {},
        response_metadata: {},
        invalid_tool_calls: [],
      });
    }

    logger.info("main-agent", "output do agente:", output.substring(0, 100) + "...");

    // Coletar quais tools o agente chamou neste turno (para a guarda de mídia determinística)
    const toolsChamadas = new Set<string>();
    for (const m of newMsgs) {
      const tcs = (m as unknown as { tool_calls?: Array<{ name?: string }> }).tool_calls;
      if (Array.isArray(tcs)) {
        for (const tc of tcs) {
          if (tc?.name) toolsChamadas.add(tc.name);
        }
      }
    }
    // Rede de segurança da sessão em risco: o modelo ignorou a instrução e não mexeu na agenda.
    // Não cancela sozinho (regex erra: "não vou conseguir estudar 4h" não é desistência); avisa
    // uma pessoa, que resolve em um clique. Melhor um aviso a mais que um lembrete a menos.
    if (sessaoEmRisco && !toolsChamadas.has("Agendar_sessao")) {
      const quando = `${rotularDia(sessaoEmRisco.inicio)} às ${rotularHora(sessaoEmRisco.inicio)}`;
      logger.warn("main-agent", "Lead parece desistir da sessão e a IA não chamou Agendar_sessao", { idConversa: state.idConversa });
      await avisarComercial(
        `⚠️ SESSÃO EM RISCO — ${state.nome} (${state.telefone}), marcada ${quando}\n` +
          `Disse: "${mensagemDoTurno.slice(0, 160)}"\n` +
          `A IA respondeu sem cancelar nem remarcar. Ajuste a agenda à mão ou responda aqui.\n` +
          `${env.CHATWOOT_BASE_URL}/app/accounts/${state.idConta}/conversations/${state.idConversa}`,
      );
    }
    // Recebe o texto COMPLETO (inclusive o preâmbulo descartado): esta guarda detecta por regex
    // "a IA narrou o envio mas não chamou a tool", e perder o preâmbulo abriria um buraco nela.
    // Na abertura não sai mídia nenhuma, nem pela guarda (conv 9476).
    let outputAposMidia = output;
    if (!String(state.idMensagem).startsWith("intro_")) {
      const guarda = await garantirMidiaEntregue(
        output,
        preambulosDescartados,
        toolsChamadas,
        state.idConta,
        state.idConversa,
      );
      outputAposMidia = guarda.restante;
      // O trecho que a guarda mandou antes do áudio já chegou ao lead: conta como texto do turno.
      mensagensAntes.push(...guarda.enviadoAntes);
    }

    // Persiste no histórico os textos de apresentação de mídia (mensagem_antes) enviados neste
    // turno. As tools de mídia mandam esse texto direto pro WhatsApp mas NÃO o salvavam no
    // n8n_historico. Numa corrida de concorrência (2ª mensagem do lead gerando run paralela), a
    // run seguinte carregava um histórico sem a etapa de mídia e a REPETIA (duplicação da conv
    // 4700). Salvar aqui fecha o buraco — vale inclusive quando o turno é abortado depois por
    // verificarNovasMsgs, pois a mídia JÁ foi enviada ao lead.
    for (const textoMidia of obterTextosMidia(state.idConversa)) {
      await salvarMensagem(state.telefone, {
        type: "ai", content: textoMidia,
        tool_calls: [], additional_kwargs: {}, response_metadata: {}, invalid_tool_calls: [],
      });
    }

    // GATE DE MATERIAL — o preço não sai antes de saber se o lead já tem material/curso.
    // A pergunta de descoberta só acontecia em 20 de 62 conversas que chegaram ao preço; sem ela
    // o agente chuta o plano e depois se corrige com um segundo preço (conv 5929). Médico passa
    // direto: a trilha Médico Legista já inclui o material.
    let outputFinal = outputAposMidia;
    const historicoComTurnoAtual = [...historico, { type: "human", content: mensagemOriginal }];
    // O que os gates seguram é a OFERTA, não só o número. Enquanto o gatilho era só o preço, um
    // lead quente que pedia pra contratar recebia o LINK direto, sem um único R$ no texto, e
    // passava por baixo dos dois gates (conv 6890: iniciante sem material levou o Anual puro
    // quando o roteiro mandava o Anual Completo). Link é oferta fechada — mais comprometedor que
    // o preço, porque já define o plano.
    const ofertaNoTurno = (texto: string) => temPrecoDePlano(texto) || temLinkDePagamento(texto);
    // Os gates valem só para a PRIMEIRA oferta da conversa. Se o lead já ouviu um valor ou já
    // recebeu um link antes (inclusive nas conversas em andamento no deploy), perguntar de
    // material agora sairia do nada — e travaria um legítimo "quanto era mesmo?".
    // Quem respondeu ao disparo da promoção veio pelo preço: os gates de material e de situação
    // segurariam a tabela atrás de duas perguntas, e "só hoje" não tem turno sobrando.
    const veioDaPromo = promocaoAtiva() && leadVeioDaPromocao(historico.filter((m) => m.type === "ai").map((m) => m.content ?? ""));
    const ofertaJaApresentada = veioDaPromo || historico.some((m) => m.type === "ai" && ofertaNoTurno(m.content ?? ""));
    const ehMedico = ehMedicoLead({ etiquetas: state.etiquetas, dadosFormulario: state.dadosFormulario, atributosContato: state.atributosContato });
    // Oferta ANTIGA não dispensa a descoberta de material. Conv 5747: a lead ouviu o Semestral em
    // agosto sem nunca ter sido perguntada; voltou em outubro com "quero rever tudo, perdi as
    // mensagens", perguntou "e quais os valores?" e levou o par com material no chute. Só uma
    // oferta dos últimos dias (negociação em curso, o "quanto era mesmo?") pula a pergunta.
    const ofertaRecente = async (): Promise<boolean> => {
      if (veioDaPromo) return true;
      if (!historico.some((m) => m.type === "ai" && ofertaNoTurno(m.content ?? ""))) return false;
      try {
        return (await falasIaDesde(state.telefone, DIAS_OFERTA_RECENTE)).some(ofertaNoTurno);
      } catch (e) {
        logger.warn("main-agent", "Não deu para ver a data da oferta anterior — tratando como recente", e);
        return true;
      }
    };
    if (
      ofertaNoTurno(outputFinal) &&
      !ehMedico &&
      !descobertaMaterialFeita(historicoComTurnoAtual) &&
      materialDeclaradoPeloLead(historicoComTurnoAtual) === null &&
      !(await ofertaRecente())
    ) {
      logger.warn("main-agent", "Oferta bloqueada: descoberta de material ainda não foi feita", {
        idConversa: state.idConversa,
        outputBloqueado: outputFinal.slice(0, 160),
      });
      outputFinal = PERGUNTA_DESCOBERTA_MATERIAL;
    }

    // TRAVA DE PREÇO DA TRILHA DE SESSÃO — nesta trilha a IA agenda, não vende: preço e link são
    // assunto da call. O prompt já proíbe, mas prompt sozinho é furado sob insistência (é o que
    // acontece hoje no funil antigo, onde a regra manda dar o número na 2ª pergunta). Aqui a
    // oferta é substituída pela ponte, no mesmo padrão do gate de material.
    //
    // Não há exceção de "sinal de compra" AQUI de propósito: quem quer comprar é atendido por uma
    // pessoa (o prompt manda usar Escalar_humano), e nesse caminho nenhum preço sai da IA — então
    // não há o que destravar. Deixar uma exceção aberta reabriria o furo que a trava fecha.
    if (trilha === "sessao" && ofertaNoTurno(outputFinal)) {
      logger.warn("main-agent", "Preço/link bloqueado: trilha de sessão estratégica", {
        idConversa: state.idConversa,
        outputBloqueado: outputFinal.slice(0, 160),
      });
      outputFinal = PONTE_PRECO_SESSAO;
    }

    // GATE DE NÍVEL SUPERIOR — vem DEPOIS da ponte de preço de propósito: a ponte termina pedindo
    // horário, e para este lead não há horário. Substitui o convite pela verdade (conv 7297).
    if (bloqueioSessao && convidaParaSessao(outputFinal)) {
      logger.warn("main-agent", `Convite para sessão bloqueado: lead inelegível (${bloqueioSessao})`, {
        idConversa: state.idConversa,
        outputBloqueado: outputFinal.slice(0, 160),
      });
      outputFinal = RESPOSTA_INELEGIVEL[bloqueioSessao];
    }

    // PROMOÇÃO — nada de instrução interna nem de tabela escrita à mão chega ao lead: a tabela
    // vai pela tool (conv 3896, 12:32: o modelo copiou "Isto SUBSTITUI a apresentação..." e o
    // formatador picotou os quatro planos). Linha com cara de prompt ou com valor riscado cai.
    if (promocaoAtiva() && !ehMedico) {
      const limpo = outputFinal.split("\n").filter((l) => !/SUBSTITUI|NÃO valem hoje|<\/?promocao>|~12x/i.test(l)).join("\n").trim();
      if (limpo !== outputFinal) {
        logger.warn("main-agent", "Promoção: linha de instrução/tabela removida da saída", { idConversa: state.idConversa, removido: outputFinal.slice(0, 160) });
        outputFinal = limpo;
      }
    }

    // PROMOÇÃO — hoje nenhum link sai da IA: os links da tabela são do preço cheio e o
    // promocional é gerado por uma pessoa (o prompt já manda escalar quando o lead topa).
    if (promocaoAtiva() && !ehMedico && temLinkDePagamento(outputFinal)) {
      logger.warn("main-agent", "Link de pagamento removido: promoção ativa, link vem do comercial", { idConversa: state.idConversa });
      outputFinal = removerLinksDePagamento(outputFinal);
    }

    // BLACK ESTENDIDA (até 30/11) — o prompt cita a tabela normal em vários pontos; se o modelo
    // escapar para um link de preço cheio, o lead cai no checkout da Black do mesmo plano.
    if (blackNovembroAtiva()) {
      const troca = trocarLinksPelaBlack(outputFinal);
      if (troca.trocados.length > 0) {
        logger.warn("main-agent", "Black estendida: link de preço cheio trocado pelo da Black", { idConversa: state.idConversa, trocados: troca.trocados });
        outputFinal = troca.texto;
      }
    }

    // TRAVA DE ELEGIBILIDADE — a IA não manda embora quem ainda está cursando. O diploma é
    // exigido na POSSE, não para prestar. Aqui não dá pra só descartar a bolha como nos outros
    // filtros: a pergunta do lead ("já posso prestar?") ficaria sem resposta, então o turno é
    // substituído pela resposta correta. Ver lib/elegibilidade.ts (conv 7197).
    if (negaElegibilidadePorGraduacao(outputFinal)) {
      logger.error("main-agent", "Resposta negava elegibilidade por graduação incompleta — substituída", {
        idConversa: state.idConversa,
        outputBloqueado: outputFinal.slice(0, 220),
      });
      outputFinal = RESPOSTA_ELEGIBILIDADE;
    }

    // GATE DE SITUAÇÃO — a oferta também espera o lead ter CONTADO a situação dele. Em agosto o
    // lead escrevia 34 caracteres em média antes de ouvir o valor: a IA vendia mentoria de R$ 4 mil
    // para quem ela não conhecia, e sem dor articulada o pitch cai no vazio. Exige duas falas
    // substantivas; monossílabo de cortesia não conta. `descobertaSituacaoFeita` é a válvula que
    // impede o gate de repetir a mesma pergunta para sempre a quem responde curto.
    if (
      ofertaNoTurno(outputFinal) &&
      !ofertaJaApresentada &&
      !ehMedico &&
      !situacaoDescoberta(historicoComTurnoAtual) &&
      !descobertaSituacaoFeita(historicoComTurnoAtual)
    ) {
      logger.warn("main-agent", "Oferta bloqueada: o lead ainda não contou a situação dele", {
        idConversa: state.idConversa,
      });
      outputFinal = PERGUNTA_DESCOBERTA_SITUACAO;
    }

    // TRAVA DO ECO — não deixa uma fala substantiva do lead receber "Claro!" de volta.
    // Aqui NÃO dá pra substituir o texto (ele iria direto pro WhatsApp): reinvocamos o agente UMA
    // vez com a instrução de reescrita. Se a segunda tentativa também ignorar o lead, mandamos a
    // primeira mesmo assim — melhor uma resposta fraca que silêncio.
    // O texto que acompanhou uma mídia (mensagem_antes) JÁ foi enviado ao lead pela tool — é parte
    // da resposta deste turno, mesmo não estando em outputFinal. Avaliar só o texto residual fazia a
    // trava disparar mesmo quando o eco tinha saído junto do áudio, e a reescrita então repetia o que
    // o lead acabara de ler: "Entendo, Joel..." seguido de "Entendi, Joel..." (conv 6948, 7 bolhas).
    const textoJaEnviado = mensagensAntes.join(" ").trim();
    const turnoCompleto = [textoJaEnviado, outputFinal].filter(Boolean).join(" ");
    // Objeção de preço respondida com pergunta é o roteiro do bloco "Tá caro" ("O que ficou mais
    // apertado, a parcela ou o valor total?"), não eco ignorado. Na conv 9721 a trava trocou essa
    // pergunta por um "boleto/PIX parcelado... Que tal começar por esse?" sem plano nenhum.
    const perguntaDeObjecaoDePreco =
      classificarObjecao(mensagemOriginal) === "preco" && turnoCompleto.includes("?");
    if (
      !mensagemOriginal.startsWith("[SISTEMA:") &&
      !perguntaDeObjecaoDePreco &&
      respostaIgnoraOLead(mensagemOriginal, turnoCompleto)
    ) {
      logger.warn("main-agent", "Resposta ignorou a fala do lead — reescrevendo", {
        idConversa: state.idConversa,
        falaDoLead: mensagemOriginal.slice(0, 120),
        primeiraResposta: outputFinal.slice(0, 120),
        textoJaEnviado: textoJaEnviado.slice(0, 120),
      });
      try {
        const retry = await agent.invoke(
          { messages: [...messages, new AIMessage(outputFinal), new HumanMessage(instrucaoReescrita(mensagemOriginal, textoJaEnviado))] },
          langfuseHandler ? { callbacks: [langfuseHandler] } : undefined,
        );
        const novas = (retry.messages ?? []).slice(messages.length + 2);
        const { output: reescrito } = montarOutputDoTurno(novas as never);
        if (reescrito.trim()) {
          outputFinal = reescrito;
          logger.info("main-agent", "Reescrita aplicada", { nova: reescrito.slice(0, 120) });
        }
      } catch (e) {
        logger.warn("main-agent", "Falha ao reescrever — mantendo a resposta original:", e);
      }
    }

    // TRAVA DE MARCADOR DO ROTEIRO — vem DEPOIS da trava do eco para conferir também a reescrita.
    // Mesmo esquema: reinvoca UMA vez pedindo o colchete preenchido; se ainda vier com marcador,
    // arranca os colchetes. Fica aqui, e não no envio, porque o turno pode virar ÁUDIO e o TTS
    // leria o marcador em voz alta (conv 9486: Mensagem 7 saiu com "[eco curto da dor dele]").
    if (temMarcadorDoRoteiro(outputFinal)) {
      logger.warn("main-agent", "Marcador do roteiro na resposta — reescrevendo", {
        idConversa: state.idConversa,
        marcadores: marcadoresDoRoteiro(outputFinal),
      });
      try {
        const retry = await agent.invoke(
          { messages: [...messages, new AIMessage(outputFinal), new HumanMessage(instrucaoPreencherMarcadores(outputFinal))] },
          langfuseHandler ? { callbacks: [langfuseHandler] } : undefined,
        );
        const novas = (retry.messages ?? []).slice(messages.length + 2);
        const { output: reescrito } = montarOutputDoTurno(novas as never);
        if (reescrito.trim()) outputFinal = reescrito;
      } catch (e) {
        logger.warn("main-agent", "Falha ao reescrever marcador — removendo os colchetes:", e);
      }
      if (temMarcadorDoRoteiro(outputFinal)) {
        logger.error("main-agent", "Reescrita manteve o marcador — colchetes removidos", {
          idConversa: state.idConversa,
          marcadores: marcadoresDoRoteiro(outputFinal),
        });
        outputFinal = removerMarcadoresDoRoteiro(outputFinal);
      }
    }

    // AVISO DE OBJEÇÃO — quando o lead trava (preço, adiamento ou forma de pagamento), o grupo do
    // comercial é avisado pra um humano poder entrar antes de o lead sumir. Uma vez por TIPO por
    // conversa. Não interfere na resposta: o try/catch é próprio justamente pra um alerta que
    // falha nunca segurar o que o lead vai receber.
    try {
      const tipoObjecao = classificarObjecao(mensagemOriginal);
      if (tipoObjecao) {
        const chave = chaveObjecao(state.idConversa, tipoObjecao);
        let primeiraVez = true;
        try {
          primeiraVez = await reivindicarAlerta(chave, state.telefone, tipoObjecao);
        } catch (e) {
          // Mesma escolha do Alertar_gestor: falha na trava avisa mesmo assim. Repetir um alerta
          // incomoda menos que perder o único aviso de um lead travando.
          logger.warn("main-agent", "Erro ao checar trava do alerta de objeção, enviando assim mesmo:", e);
        }
        if (primeiraVez) {
          const link = `${env.CHATWOOT_BASE_URL}/app/accounts/${env.CHATWOOT_ACCOUNT_ID}/conversations/${state.idConversa}`;
          try {
            await avisarGrupo(
              env.CHATWOOT_COMERCIAL_CONVERSATION_ID,
              montarAlertaObjecao({
                tipo: tipoObjecao,
                nome: state.nome,
                telefone: state.telefone,
                fala: mensagemOriginal,
                link,
              }),
            );
            logger.info("main-agent", "Comercial avisado: lead esbarrou em objeção", {
              idConversa: state.idConversa,
              tipo: tipoObjecao,
            });
          } catch (e) {
            await liberarAlerta(chave).catch(() => {});
            logger.warn("main-agent", "Erro ao avisar o comercial sobre a objeção:", e);
          }
        }
        // Nota privada com o roteiro pro atendente. Em segundo plano: gerar o texto leva uma
        // chamada ao modelo, e a resposta do lead não pode esperar por isso.
        void criarNotaAtendente({
          idConversa: state.idConversa,
          telefone: state.telefone,
          nome: state.nome,
          descricaoCard: String(state.tarefa?.["description"] ?? ""),
          gatilho: { tipo: "objecao", objecao: tipoObjecao, fala: mensagemOriginal, resposta: outputFinal },
        });
      }
    } catch (e) {
      logger.warn("main-agent", "Falha no aviso de objeção (ignorada):", e);
    }

    // GATE DE FORMA DE PAGAMENTO — quando a resposta promete boleto/PIX parcelado, o link tem
    // que ser o do parcelado. Na conv 7021 a lead disse "não vou ter esse limite no cartão" e
    // recebeu o link do CARTÃO rotulado "Parcelado": ela abre, não consegue pagar e some.
    // Roda ANTES do guard de Kanban de propósito — se escalarmos, nenhum link foi enviado e o
    // card não pode ser marcado como "link enviado".
    const conferencia = conferirFormaDePagamento(outputFinal);
    if (conferencia.corrigidos.length > 0) {
      logger.warn("main-agent", "Link de cartão trocado pelo de parcelado", {
        idConversa: state.idConversa,
        corrigidos: conferencia.corrigidos,
      });
      outputFinal = conferencia.texto;
    }
    if (conferencia.semParcelado.length > 0) {
      // Esses planos não têm link de parcelado e inventar URL não é opção. Qualquer coisa que
      // saísse daqui seria uma promessa que não dá pra cumprir, então o turno inteiro é
      // descartado e um humano assume — escalação SILENCIOSA, o lead não é avisado.
      const rotulos = conferencia.semParcelado.map((p) => ROTULO_PLANO[p]).join(", ");
      logger.error("main-agent", "Parcelado prometido para plano que só tem cartão — escalando", {
        idConversa: state.idConversa,
        planos: rotulos,
        outputDescartado: outputFinal.slice(0, 200),
      });
      await escalarParaHumano(
        {
          telefone: state.telefone,
          nome: state.nome,
          idConta: state.idConta,
          idConversa: state.idConversa,
          idInbox: state.idInbox,
          ultimaMensagem: mensagemOriginal,
        },
        `O lead precisa de boleto/PIX parcelado e o plano em jogo (${rotulos}) só tem link de cartão. ` +
          `A IA ia mandar o link do cartão rotulado como parcelado — o lead não conseguiria pagar. ` +
          `Atendimento pausado antes do envio: defina com ele a forma de pagamento e mande o link certo.`,
      );
      return { outputAgente: "" };
    }

    // ESCALAÇÃO SILENCIOSA — o lead nunca sabe que foi transferido (conv 4014: logo depois de ele
    // dizer "tá respondendo via IA", o modelo escreveu "vou passar para um humano da equipe",
    // confirmando a suspeita). O prompt já proibia; aqui a frase é removida antes de sair.
    const semAnuncio = removerAnuncioDeEscalacao(outputFinal);
    if (semAnuncio.removidas.length > 0) {
      logger.warn("main-agent", "Anúncio de escalação removido da saída", {
        idConversa: state.idConversa,
        removidas: semAnuncio.removidas,
      });
      outputFinal = semAnuncio.texto;
      // Anunciou transferência sem chamar a tool: a intenção era escalar, então escala de fato —
      // senão o turno ficaria mudo e ninguém assumiria a conversa.
      if (!toolsChamadas.has("Escalar_humano")) {
        await escalarParaHumano(
          {
            telefone: state.telefone,
            nome: state.nome,
            idConta: state.idConta,
            idConversa: state.idConversa,
            idInbox: state.idInbox,
            ultimaMensagem: mensagemOriginal,
          },
          "A IA ia dizer ao lead que passaria o atendimento para um humano (frase removida antes do envio). " +
            "Assuma a conversa: o ponto que ela não conseguiu resolver está na última mensagem do lead.",
        );
      }
    }

    // GUARD DETERMINÍSTICO — mover pra "Aguardando Pagamento" ao apresentar o preço.
    // Mesmo modo de falha do guard de Conexão acima: o prompt manda mover o card no pitch e o LLM
    // dropa o Atualizar_tarefa. Consequência cara: a SEQUENCIA_POS_PRECO (que leva o áudio de
    // recuperação do Walker em t+3h) só roda para cards em "Aguardando Pagamento", e só 13 dos 61
    // leads que ouviram o preço desde 17/08 chegaram lá — o áudio disparou 1 vez em 8 dias.
    // Só AVANÇA: não toca em cards já em Aguardando Pagamento(8), Ganho(9) ou Perdido(11).
    // O link pode ter saído no texto que acompanhou uma mídia (mensagem_antes), que a tool já
    // enviou ao lead e não está em outputFinal — por isso a checagem olha o turno inteiro.
    const turnoEnviado = [textoJaEnviado, outputFinal].filter(Boolean).join("\n");
    // O LINK sozinho também conta. Na conv 6890 a lead voltou com "Gostaria de contratar a
    // mentoria" e a IA mandou o link do Anual SEM escrever um único valor: com o gatilho só no
    // preço, o guard não rodaria e o "link enviado" (que roteia para a cadência de lembrete,
    // 20min) ficaria sem ninguém para escrevê-lo, agora que o LLM não pode mais escrevê-lo.
    const linkEnviado = temLinkDePagamento(turnoEnviado);
    if (temPrecoDePlano(turnoEnviado) || linkEnviado) {
      await moverParaAguardandoPagamento(state.idConta, tarefa as Record<string, unknown>, etapas, linkEnviado);
    } else if (!ofertaJaApresentada) {
      await desfazerPagamentoPrematuro(state.idConta, tarefa as Record<string, unknown>, etapas, stepAntesDoTurno);
    }

    return { outputAgente: outputFinal };
  } catch (e) {
    logger.error("main-agent", "Erro no agente:", e);
    return { outputAgente: "", erroFatal: true };
  } finally {
    await finalizarLangfuseHandler(langfuseHandler);
  }
}

async function verificarNovasMsgs(state: MainAgentStateType) {
  try {
    // A IA foi pausada DURANTE este turno? O webhook checa a label na entrada, mas um turno que
    // já estava rodando seguia enviando por cima do humano que assumiu — e o turno que escala a
    // si mesmo chegava aqui com a label já removida (conv 8660). Checa de novo antes de enviar.
    try {
      const conversa = (await buscarConversa(state.idConta, state.idConversa)) as { labels?: string[] };
      if (iaEstaPausada(conversa.labels)) {
        logger.warn("main-agent", "IA pausada durante o turno — resposta descartada antes do envio", {
          idConversa: state.idConversa,
          outputDescartado: (state.outputAgente ?? "").slice(0, 160),
        });
        return { novasMensagens: false, outputAgente: "" };
      }
    } catch (e) {
      logger.warn("main-agent", "Não deu para reconferir a pausa antes de enviar", e);
    }

    const ultima = await buscarUltimaMensagem(state.telefone);
    const novas = ultima !== null;
    logger.info("main-agent", "verificarNovasMsgs:", novas);
    return { novasMensagens: novas };
  } catch (e) {
    logger.error("main-agent", "verificarNovasMsgs erro:", e);
    return { novasMensagens: false, erroFatal: true };
  }
}

async function formatarSsmlNo(state: MainAgentStateType) {
  try {
    logger.info("main-agent", "formatando SSML...");
    const ssml = await formatarSsmlFn(state.outputAgente);
    return { ssml };
  } catch (e) {
    logger.error("main-agent", "formatarSsmlNo erro:", e);
    return { ssml: "", erroFatal: true };
  }
}

async function gerarAudio(state: MainAgentStateType) {
  logger.info("main-agent", "gerando áudio TTS...");
  // Show "recording" indicator only during actual audio generation (matches n8n timing)
  try {
    await atualizarPresenca(state.idConta, state.idConversa, "recording");
  } catch (e) {
    logger.error("main-agent", "atualizarPresenca erro:", e);
  }
  try {
    const audioBuffer = await gerarAudioTts(state.ssml);
    return { audioBuffer };
  } catch (e) {
    logger.error("main-agent", "Erro ao gerar áudio, fallback para texto:", e);
    return { audioBuffer: null };
  }
}

async function enviarTextoComHistorico(state: MainAgentStateType) {
  // Salvar histórico ANTES de enviar — evita que resposta do lead durante o envio
  // (que pode levar 30s+ com múltiplos blocos) cause reinício da conversa por falta de contexto
  await salvarMensagem(state.telefone, {
    type: "ai", content: state.outputAgente,
    tool_calls: [], additional_kwargs: {}, response_metadata: {}, invalid_tool_calls: [],
  });
  const formatado = formatarTextoFn(state.outputAgente); // determinístico desde o bug das convs 6941/6943
  // Cada frase vira uma mensagem separada (bolhas distintas). Remove frases já ditas em turnos
  // anteriores (blocoRepeteSaidaRecente: se sobra nada, o silêncio é a resposta certa), frases que o LLM repetiu do
  // texto já enviado como apresentação de áudio/vídeo (mensagem_antes), narrações de ação interna,
  // nomes de tool vazados e fechos passivos/robóticos banidos (blocoTemFraseProibida).
  // O anúncio curto de link ("Vou gerar o link pra você... Pode ser?") vira a pergunta do roteiro
  // ANTES dos filtros: sozinho, o filtro de anúncio derrubava a frase e sobrava "Pode ser?" (conv 9360).
  const frasesBrutas = normalizarPedidoDeLink(dividirMensagem(formatado).flatMap((bloco) => dividirEmFrases(bloco)));
  // Trava de cardápio: no máximo UM plano com preço por turno (ver blocoIntroduzSegundoPlano).
  iniciarTurnoDePreco(state.idConversa);
  let frases = frasesBrutas.filter((f) => !blocoSoEmoji(f) && !blocoRepeteSaidaRecente(state.idConversa, f) && !blocoDuplicaMidia(state.idConversa, f) && !blocoNarraEnvioMidia(state.idConversa, f) && !blocoNarraAcaoInterna(f) && !blocoTemFraseProibida(f) && !blocoEhNomeDeTool(f) && !blocoVazaJargaoInterno(f) && !blocoIntroduzSegundoPlano(state.idConversa, f) && !blocoPerguntaEscolhaDeCardapio(state.idConversa, f));
  // Salvaguarda: se o filtro esvaziou a mensagem só por causa do fecho passivo (a IA respondeu
  // apenas com um "estou aqui para ajudar"), não ficar em silêncio — relaxa APENAS esse filtro e
  // envia a última frase. Se sobrou só duplicata de mídia / nome de tool, aí sim fica em silêncio.
  if (frases.length === 0 && frasesBrutas.length > 0) {
    const semFechoPassivo = frasesBrutas.filter((f) => !blocoSoEmoji(f) && !blocoRepeteSaidaRecente(state.idConversa, f) && !blocoDuplicaMidia(state.idConversa, f) && !blocoNarraEnvioMidia(state.idConversa, f) && !blocoNarraAcaoInterna(f) && !blocoEhNomeDeTool(f) && !blocoVazaJargaoInterno(f));
    if (semFechoPassivo.length > 0) {
      logger.warn("main-agent", "Só fecho passivo sobrou após o filtro — enviando a última frase pra não ficar em silêncio");
      frases = [semFechoPassivo[semFechoPassivo.length - 1]!];
    }
  }
  // TETO DE BOLHAS — o último passo antes do envio. Os tetos do prompt eram honra: o modelo
  // escrevia um parágrafo e o divisor por ponto final o transformava em 8 bolhas seguidas
  // (conv 7021). Aqui nada se perde, só se funde. Ver agruparAteLimite.
  if (frases.length > MAX_BOLHAS_POR_TURNO) {
    logger.info("main-agent", `Teto de bolhas: ${frases.length} frases fundidas em ${MAX_BOLHAS_POR_TURNO}`, { idConversa: state.idConversa });
    frases = agruparAteLimite(frases);
  }
  for (const frase of frases) {
    // "Digitando" com delay proporcional ao tamanho ANTES de cada mensagem, simulando digitação
    await pausaComDigitando(state.idConta, state.idConversa, calcularDelayDigitando(frase));
    await enviarMensagem(state.idConta, state.idConversa, frase);
  }
}

export async function enviarAudioNo(state: MainAgentStateType) {
  if (state.audioBuffer) {
    logger.info("main-agent", "enviando áudio...");
    try {
      // Salvar histórico ANTES de enviar o áudio pelo mesmo motivo que o texto
      await salvarMensagem(state.telefone, {
        type: "ai",
        content: state.outputAgente,
        tool_calls: [],
        additional_kwargs: {},
        response_metadata: {},
        invalid_tool_calls: [],
      });
      await enviarArquivo(
        state.idConta,
        state.idConversa,
        state.audioBuffer,
        "resposta.mp3",
        "audio/mpeg",
        { isRecordedAudio: true, transcribedText: state.outputAgente },
      );
      return {};
    } catch (e) {
      logger.error("main-agent", "Erro ao enviar áudio, fallback para texto:", e);
    }
  }

  // Fallback: enviar como texto
  await enviarTextoComHistorico(state);
  return {};
}

async function formatarTextoNo(state: MainAgentStateType) {
  try {
    logger.info("main-agent", "formatando texto...");
    try {
      await atualizarPresenca(state.idConta, state.idConversa, true);
    } catch (e) {
      logger.error("main-agent", "atualizarPresenca erro:", e);
    }
    const respostaFormatada = formatarTextoFn(state.outputAgente);
    return { respostaFormatada };
  } catch (e) {
    logger.error("main-agent", "formatarTextoNo erro:", e);
    return { respostaFormatada: "", erroFatal: true };
  }
}

async function enviarTextoNo(state: MainAgentStateType) {
  try {
    logger.info("main-agent", "enviando texto...");
    await enviarTextoComHistorico(state);
    return {};
  } catch (e) {
    logger.error("main-agent", "enviarTextoNo erro:", e);
    return { erroFatal: true };
  }
}

async function enviarErroFallback(state: MainAgentStateType) {
  try {
    await enviarMensagem(state.idConta, state.idConversa,
      "Desculpe, estou com dificuldades técnicas. Um atendente entrará em contato em breve.");
  } catch (e) {
    logger.error("main-agent", "Erro ao enviar fallback:", e);
  }
  return {};
}

async function liberarLockNo(state: MainAgentStateType) {
  logger.info("main-agent", "liberando lock para:", chaveLock(state));
  try { await atualizarPresenca(state.idConta, state.idConversa, false); } catch (e) { logger.warn("main-agent", "atualizarPresenca:", e); }
  await liberarLock(chaveLock(state));
  return {};
}

// --- Construção do grafo ---

export function rotaStale(state: MainAgentStateType): string {
  const dest = state.stale ? "end" : "tentar_lock";
  logger.info("main-agent", `rotaStale → ${dest}`, { stale: state.stale, idMensagem: state.idMensagem });
  return dest;
}

export function rotaLock(state: MainAgentStateType): string {
  let dest: string;
  if (!state.locked) dest = "buscar_referenciada";
  else if (state.lockTentativas >= env.LOCK_MAX_RETRIES) dest = "end";
  else dest = "esperar_retry";
  logger.info("main-agent", `rotaLock → ${dest}`, { locked: state.locked, tentativas: state.lockTentativas });
  return dest;
}

export function rotaNovasMsgs(state: MainAgentStateType): string {
  let dest: string;
  if (state.erroFatal) dest = "enviar_erro_fallback";
  else if (state.novasMensagens) dest = "liberar_lock";
  else {
    const output = state.outputAgente ?? "";
    if (!output || output.startsWith("Agent stopped") || output.trim() === "") {
      dest = "liberar_lock";
    } else {
      dest = state.mensagemDeAudio ? "formatar_ssml" : "formatar_texto";
    }
  }
  logger.info("main-agent", `rotaNovasMsgs → ${dest}`, {
    erroFatal: state.erroFatal,
    novasMensagens: state.novasMensagens,
    mensagemDeAudio: state.mensagemDeAudio,
    outputLen: (state.outputAgente ?? "").length,
  });
  return dest;
}

function rotaErroOuProximo(proximo: string) {
  return (state: MainAgentStateType) => state.erroFatal ? "liberar_lock" : proximo;
}

// Após coletar a fila: se veio VAZIA, significa que uma execução concorrente já drenou e
// respondeu a esta mensagem (corrida debounce/lock). Reprocessar aqui cairia no fallback
// `mensagemProcessada` do executarAgente e geraria uma resposta DUPLICADA e fora de ordem
// (bug da conv 4407: a IA reenviou o convite de vaga depois de já ter feito o pitch). Aborta.
export function rotaColeta(state: MainAgentStateType): string {
  if (state.erroFatal) return "liberar_lock";
  const vazia = !state.mensagensAgregadas || state.mensagensAgregadas.trim() === "";
  if (vazia) {
    logger.info("main-agent", "rotaColeta → liberar_lock (fila vazia: mensagem já tratada por execução concorrente)");
    return "liberar_lock";
  }
  return "executar_agente";
}

export async function criarGrafoAgenteClinica() {
  const checkpointer = await obterCheckpointer();
  const grafo = new StateGraph(MainAgentState)
    .addNode("enfileirar", enfileirar)
    .addNode("esperar_debounce", esperarDebounce)
    .addNode("verificar_stale", verificarStale)
    .addNode("tentar_lock", tentarLockNo)
    .addNode("esperar_retry", esperarRetry)
    .addNode("buscar_referenciada", buscarReferenciada)
    .addNode("coletar_mensagens", coletarMensagens)
    .addNode("executar_agente", executarAgente)
    .addNode("verificar_novas_msgs", verificarNovasMsgs)
    .addNode("formatar_ssml", formatarSsmlNo)
    .addNode("gerar_audio", gerarAudio)
    .addNode("enviar_audio", enviarAudioNo)
    .addNode("formatar_texto", formatarTextoNo)
    .addNode("enviar_texto", enviarTextoNo)
    .addNode("enviar_erro_fallback", enviarErroFallback)
    .addNode("liberar_lock", liberarLockNo)

    // Arestas
    .addEdge("__start__", "enfileirar")
    .addEdge("enfileirar", "esperar_debounce")
    .addEdge("esperar_debounce", "verificar_stale")
    .addConditionalEdges("verificar_stale", rotaStale, {
      end: "__end__",
      tentar_lock: "tentar_lock",
    })
    .addConditionalEdges("tentar_lock", rotaLock, {
      buscar_referenciada: "buscar_referenciada",
      esperar_retry: "esperar_retry",
      end: "__end__",
    })
    .addEdge("esperar_retry", "tentar_lock")
    .addConditionalEdges("buscar_referenciada", rotaErroOuProximo("coletar_mensagens"), {
      coletar_mensagens: "coletar_mensagens",
      liberar_lock: "liberar_lock",
    })
    .addConditionalEdges("coletar_mensagens", rotaColeta, {
      executar_agente: "executar_agente",
      liberar_lock: "liberar_lock",
    })
    .addConditionalEdges("executar_agente", rotaErroOuProximo("verificar_novas_msgs"), {
      verificar_novas_msgs: "verificar_novas_msgs",
      liberar_lock: "liberar_lock",
    })
    .addConditionalEdges("verificar_novas_msgs", rotaNovasMsgs, {
      enviar_erro_fallback: "enviar_erro_fallback",
      formatar_ssml: "formatar_ssml",
      formatar_texto: "formatar_texto",
      liberar_lock: "liberar_lock",
    })
    .addConditionalEdges("formatar_ssml", rotaErroOuProximo("gerar_audio"), {
      gerar_audio: "gerar_audio",
      liberar_lock: "liberar_lock",
    })
    .addEdge("gerar_audio", "enviar_audio")
    .addEdge("enviar_audio", "liberar_lock")
    .addConditionalEdges("formatar_texto", rotaErroOuProximo("enviar_texto"), {
      enviar_texto: "enviar_texto",
      liberar_lock: "liberar_lock",
    })
    .addEdge("enviar_texto", "liberar_lock")
    .addEdge("enviar_erro_fallback", "liberar_lock")
    .addEdge("liberar_lock", END);

  return grafo.compile({ checkpointer });
}
