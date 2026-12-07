const obrigatorias = [
  "DATABASE_URL",
  "OPENAI_API_KEY",
  "CHATWOOT_BASE_URL",
  "CHATWOOT_API_TOKEN",
  "CHATWOOT_ACCOUNT_ID",
  "ELEVENLABS_API_KEY",
  "ELEVENLABS_VOICE_ID",
  "CHATWOOT_INBOX_ID",
  "CHATWOOT_ALERT_INBOX_ID",
  "CHATWOOT_ALERT_CONVERSATION_ID",
] as const;

for (const variavel of obrigatorias) {
  if (!process.env[variavel]) {
    throw new Error(`Variável de ambiente obrigatória ausente: ${variavel}`);
  }
}

// Sem barra no fim, venha como vier do Coolify: com "https://chat.stkd.site/" o link montado nos
// alertas do grupo comercial saía "chat.stkd.site//app/accounts/..." e o WhatsApp não abria.
export function semBarraFinal(url: string): string {
  return url.replace(/\/+$/, "");
}

export const env = {
  PORT: Number(process.env["PORT"] ?? "3000"),
  DATABASE_URL: process.env["DATABASE_URL"]!,

  OPENAI_API_KEY: process.env["OPENAI_API_KEY"]!,
  OPENAI_MODEL: process.env["OPENAI_MODEL"] ?? "gpt-5.2",
  OPENAI_MODEL_MINI: process.env["OPENAI_MODEL_MINI"] ?? "gpt-4.1-mini",

  CHATWOOT_BASE_URL: semBarraFinal(process.env["CHATWOOT_BASE_URL"]!),
  CHATWOOT_API_TOKEN: process.env["CHATWOOT_API_TOKEN"]!,
  CHATWOOT_ACCOUNT_ID: process.env["CHATWOOT_ACCOUNT_ID"]!,
  // Usuário do Chatwoot com que o app envia. Serve para distinguir a fala do agente
  // da fala de um atendente humano na hora de registrar as saídas na memória da IA.
  CHATWOOT_AGENT_USER_ID: Number(process.env["CHATWOOT_AGENT_USER_ID"] ?? 3),
  CHATWOOT_INBOX_ID: Number(process.env["CHATWOOT_INBOX_ID"]!),
  // ⚠️ Declarada e obrigatória, mas NUNCA lida fora deste arquivo: todo o roteiro de alerta é por
  // conversation_id. Fica só porque removê-la exige mexer no Coolify.
  CHATWOOT_ALERT_INBOX_ID: process.env["CHATWOOT_ALERT_INBOX_ID"]!,
  // Grupo da mentoria — venda aprovada, monitor de edital e monitor de notícias.
  CHATWOOT_ALERT_CONVERSATION_ID: process.env["CHATWOOT_ALERT_CONVERSATION_ID"]!,
  // Grupo do comercial ("Lead - Comercial - Vestigium") — tudo que é sobre LEAD: IA pausada,
  // lead quente e objeção. Opcional DE PROPÓSITO: se entrasse em `obrigatorias`, um deploy antes
  // de configurar a variável no Coolify derrubaria o app no boot. Sem ela, o pior caso é o alerta
  // continuar caindo no grupo antigo.
  CHATWOOT_COMERCIAL_CONVERSATION_ID:
    process.env["CHATWOOT_COMERCIAL_CONVERSATION_ID"] ?? process.env["CHATWOOT_ALERT_CONVERSATION_ID"]!,

  ELEVENLABS_API_KEY: process.env["ELEVENLABS_API_KEY"]!,
  ELEVENLABS_VOICE_ID: process.env["ELEVENLABS_VOICE_ID"]!,

  TZ: process.env["TZ"] ?? "America/Sao_Paulo",

  // 25s → 35s (04/10/2026): lead que manda mensagem picada ainda estava digitando quando a IA
  // começava a responder (conv 9614). Conta a partir da ÚLTIMA mensagem (verificarStale).
  DEBOUNCE_DELAY_MS: Number(process.env["DEBOUNCE_DELAY_MS"] ?? "35000"),
  // 12 x 16s ≈ 3,2 min de espera: cobre o turno de áudio (bolhas + ~1 min "gravando"). Com 5, a
  // mensagem que o lead mandava durante a gravação desistia da trava antes de o turno acabar, e o
  // turno descartava a própria resposta ao ver a mensagem nova: ninguém respondia.
  // 12 → 16 (~4,3 min) em 04/10/2026, acompanhando o "digitando" mais lento (6-20s por bolha).
  LOCK_MAX_RETRIES: Number(process.env["LOCK_MAX_RETRIES"] ?? "16"),
  LOCK_RETRY_DELAY_MS: Number(process.env["LOCK_RETRY_DELAY_MS"] ?? "16000"),
  LOCK_TTL_MINUTES: Number(process.env["LOCK_TTL_MINUTES"] ?? "8"),

  LANGFUSE_SECRET_KEY: process.env["LANGFUSE_SECRET_KEY"] ?? "",
  LANGFUSE_PUBLIC_KEY: process.env["LANGFUSE_PUBLIC_KEY"] ?? "",
  LANGFUSE_BASEURL: process.env["LANGFUSE_BASEURL"] ?? "https://cloud.langfuse.com",

  MONITOR_TERMOS: process.env["MONITOR_TERMOS"] ?? "perito criminal,perito oficial,polícia científica,polícia técnico-científica,papiloscopista,médico legista,perito médico legista,criminalística,medicina legal",
  MONITOR_INTERVALO_MS: Number(process.env["MONITOR_INTERVALO_MS"] ?? "300000"), // 5 minutos
  MONITOR_ATIVO: process.env["MONITOR_ATIVO"] !== "false", // ligado por default

  // Monitor de edital do Cebraspe (consulta a API oficial e avisa o grupo quando o edital sai)
  MONITOR_EDITAL_INTERVALO_MS: Number(process.env["MONITOR_EDITAL_INTERVALO_MS"] ?? "120000"), // 2 minutos
  MONITOR_EDITAL_ATIVO: process.env["MONITOR_EDITAL_ATIVO"] !== "false", // ligado por default

  // Webhook Vendas da TMB — validação opcional por header (campos "Chave"/"Valor" da config da TMB).
  // Se TMB_WEBHOOK_SECRET estiver vazio, a validação é ignorada (útil no primeiro teste).
  TMB_WEBHOOK_HEADER: (process.env["TMB_WEBHOOK_HEADER"] ?? "x-tmb-token").toLowerCase(),
  TMB_WEBHOOK_SECRET: process.env["TMB_WEBHOOK_SECRET"] ?? "",

  // Meta Marketing API — só para os relatórios de mídia (bun run meta). Opcionais: sem elas o app
  // sobe normal, apenas o script de relatório avisa que falta configurar.
  META_ACCESS_TOKEN: process.env["META_ACCESS_TOKEN"] ?? "",
  META_AD_ACCOUNT_ID: process.env["META_AD_ACCOUNT_ID"] ?? "",

  // Central Vestigium (painel interno): recebe cópia dos webhooks de pagamento, sem CPF.
  // Vazio = não encaminha. Ex.: CENTRAL_INGEST_URL=https://painel.mentoriavestigium.com.br
  CENTRAL_INGEST_URL: process.env["CENTRAL_INGEST_URL"] ?? "",
  CENTRAL_INGEST_CHAVE: process.env["CENTRAL_INGEST_CHAVE"] ?? "",

  KANBAN_BOARD_ID: Number(process.env["KANBAN_BOARD_ID"] ?? "1"),
  // Quadro "Renovação - Mentoria Vestigium" (cards criados pela rotina de retenção da Central).
  KANBAN_BOARD_RENOVACAO_ID: Number(process.env["KANBAN_BOARD_RENOVACAO_ID"] ?? "14"),
  GRUPO_ESPERA_LINK: process.env["GRUPO_ESPERA_LINK"] ?? "https://chat.whatsapp.com/IV5ub2oizto08ulrTaNuTO?mode=gi_t",
  // Lista de espera só de médicos (trilha Médico Legista). Quem não é médico segue no link acima.
  GRUPO_ESPERA_MEDICOS_LINK: process.env["GRUPO_ESPERA_MEDICOS_LINK"] ?? "https://chat.whatsapp.com/IFGQty2tgpADETAbYJmbMs?mode=gi_t",
  TEMPLATE_DELAY_MS: Number(process.env["TEMPLATE_DELAY_MS"] ?? "300000"), // 5 minutos
  MODO_TESTE: process.env["MODO_TESTE"] === "true",

  // Relatório diário do grupo do comercial (lib/relatorio-comercial.ts). Desligado por padrão:
  // liga depois de conferir o texto com `bun run src/scripts/relatorio-comercial.ts`.
  RELATORIO_COMERCIAL_ATIVO: process.env["RELATORIO_COMERCIAL_ATIVO"] === "true",
  // Limpeza semanal: encerra conversas abertas paradas há 30+ dias (segunda, 4h). Desliga com "false".
  LIMPEZA_CONVERSAS_ATIVA: process.env["LIMPEZA_CONVERSAS_ATIVA"] !== "false",
  // Nota privada pro atendente na objeção e no fim do follow-up (lib/nota-atendente.ts).
  NOTA_ATENDENTE_ATIVA: process.env["NOTA_ATENDENTE_ATIVA"] !== "false", // ligada por default

  // Google Calendar via OAuth (não Service Account): o Workspace da csiacademy.com.br aplica
  // `iam.managed.disableServiceAccountKeyCreation` e proíbe chaves de conta de serviço. OAuth passa
  // por essa política E, agindo como um usuário real, consegue criar sala do Meet por evento —
  // coisa que Service Account em calendário compartilhado não faz.
  // O app é INTERNO no Workspace, então o refresh token não expira.
  // Opcionais de propósito: sem elas o app sobe normal e AGENDA_ATIVA fica desligada.
  AGENDA_ATIVA: process.env["AGENDA_ATIVA"] === "true",
  GOOGLE_OAUTH_CLIENT_ID: process.env["GOOGLE_OAUTH_CLIENT_ID"] ?? "",
  GOOGLE_OAUTH_CLIENT_SECRET: process.env["GOOGLE_OAUTH_CLIENT_SECRET"] ?? "",
  GOOGLE_OAUTH_REFRESH_TOKEN: process.env["GOOGLE_OAUTH_REFRESH_TOKEN"] ?? "",
  GOOGLE_CALENDAR_ID_GUSTHAVO: process.env["GOOGLE_CALENDAR_ID_GUSTHAVO"] ?? "",
  GOOGLE_CALENDAR_ID_PEDRO: process.env["GOOGLE_CALENDAR_ID_PEDRO"] ?? "",

  // Planilha "[MENTORADOS] [FORMULÁRIO] - ALUNOS": cada Diagnóstico Inicial do Respondi vira uma
  // linha na aba que recebia o Google Forms antigo. Usa o mesmo OAuth da agenda. Vazia = desligado.
  PLANILHA_ALUNOS_ID: process.env["PLANILHA_ALUNOS_ID"] ?? "1-VKYBb4t6W99VW_vv4eVYdogtHvj8kq8F7g4RI1LUkA",
  PLANILHA_ALUNOS_GID: Number(process.env["PLANILHA_ALUNOS_GID"] ?? "2095691951"),

  // Planilha "LEADS - OPERACAO PERITO", aba black-2026: cadastro e mini pesquisa da LP
  // lp.mentoriavestigium.com.br/lista-vip (Black Antecipada, 03/11/2026). Mesmo OAuth da agenda,
  // e contato@csiacademy.com.br precisa ser Editor da planilha. ID vazio = desligado.
  PLANILHA_BLACK_ID: process.env["PLANILHA_BLACK_ID"] ?? "1WhM9OjlHtj_WcRgM9ybUkh20lB43TeXPjGKWzZeMMg4",
  PLANILHA_BLACK_GID: Number(process.env["PLANILHA_BLACK_GID"] ?? "784338254"),

  // Corretor de discursivas no WhatsApp do Suporte 1 (src/corretor/). O aluno digita /corrigir.
  //   "off"   → desligado: o Suporte 1 segue só com a equipe.
  //   "teste" → só conversas com a etiqueta "teste-corretor" (para validar antes de abrir).
  //   "on"    → qualquer número que mandar /corrigir no Suporte 1.
  // Default "on" desde 13/10/2026 (liberado pelo Walker para todos); "teste" ou "off" no Coolify
  // fecham de novo sem deploy de código.
  CORRETOR_MODO: (["off", "teste", "on"] as const).includes(
    process.env["CORRETOR_MODO"] as "off" | "teste" | "on",
  )
    ? (process.env["CORRETOR_MODO"] as "off" | "teste" | "on")
    : "on",
  CORRETOR_INBOX_ID: Number(process.env["CORRETOR_INBOX_ID"] ?? "13"), // #01 Suporte
  CORRETOR_LIMITE_DIARIO: Number(process.env["CORRETOR_LIMITE_DIARIO"] ?? "5"),
  // Modelo PRÓPRIO do corretor, separado do OPENAI_MODEL da vendedora (gpt-4o em produção):
  // no primeiro teste real (conv 10066, 13/10/2026) o gpt-4o deu uma correção rasa e apontou
  // erro de vírgula inexistente; o gpt-5.2 foi o validado com o perfil PCDF.
  CORRETOR_MODELO: process.env["CORRETOR_MODELO"] ?? "gpt-5.2",
  // Avaliações por correção (entrega a de nota mediana). 1 = mais barato; 3 = nota mais estável
  // (um item de fronteira mudava ~3 pontos entre rodadas da mesma resposta), ~3x o custo.
  CORRETOR_VOTOS: Number(process.env["CORRETOR_VOTOS"] ?? "1"),

  // Funil de sessão estratégica: a IA deixa de fechar por texto e passa a agendar call.
  // Reverter é trocar esta variável para "off" no Coolify e redeployar — NUNCA um git revert
  // (o revert de bf3063d mostrou que ele leva junto correções boas que vieram no mesmo commit).
  //   "off"    → comportamento IDÊNTICO ao de hoje; o código da trilha de call fica inerte.
  //   "piloto" → só o tier "call" (respondeu que teria condição de investir) vai para a sessão;
  //              o tier "ia" segue byte a byte no fluxo antigo.
  //   "on"     → todos vão para a sessão.
  // Default "off" DE PROPÓSITO: dá para deployar o código antes de decidir ligar.
  FUNIL_CALL: (["off", "piloto", "on"] as const).includes(
    process.env["FUNIL_CALL"] as "off" | "piloto" | "on",
  )
    ? (process.env["FUNIL_CALL"] as "off" | "piloto" | "on")
    : "off",
} as const;
