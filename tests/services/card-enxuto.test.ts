import { describe, test, expect, afterEach } from "bun:test";
import { buscarConversa, buscarConversasDoContato, cardIncompleto } from "../../src/services/chatwoot.ts";

// Chatwoot 4.20 (30/11/2026): a conversa traz o card só como { id }. As buscas completam o card
// pela API de Kanban para quem lê etapa/descrição/board.steps (pagamento, agente, template).
const fetchOriginal = globalThis.fetch;
afterEach(() => { globalThis.fetch = fetchOriginal; });

const CARD = {
  id: 10812, board_id: 1, board_step_id: 10, description: "🟣 - Concurso: PCMG",
  board: { id: 1, name: "Funil", steps: [{ id: 9, name: "Ganho" }] },
};

function mockFetch(rotas: Record<string, unknown>) {
  const chamadas: string[] = [];
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    chamadas.push(u);
    const chave = Object.keys(rotas).find((k) => u.includes(k));
    if (!chave) return new Response("nao encontrado", { status: 404 });
    return new Response(JSON.stringify(rotas[chave]), { status: 200 });
  }) as typeof fetch;
  return chamadas;
}

describe("card enxuto da conversa (Chatwoot 4.20)", () => {
  test("cardIncompleto: só { id } é incompleto; card com board_id não", () => {
    expect(cardIncompleto({ id: 1 })).toBe(true);
    expect(cardIncompleto({ id: 1, board_id: 1 })).toBe(false);
    expect(cardIncompleto(undefined)).toBe(false);
    expect(cardIncompleto({})).toBe(false);
  });

  test("buscarConversa completa o card e repõe o kanban_board", async () => {
    mockFetch({
      "/conversations/18313": { id: 18313, kanban_task: { id: 10812 } },
      "/kanban/tasks/10812": CARD,
    });
    const c = await buscarConversa(1, 18313) as Record<string, any>;
    expect(c.kanban_task.board_id).toBe(1);
    expect(c.kanban_task.board_step_id).toBe(10);
    expect(c.kanban_board.steps[0].name).toBe("Ganho");
  });

  test("card já completo não gera chamada extra", async () => {
    const chamadas = mockFetch({ "/conversations/7288": { id: 7288, kanban_task: CARD } });
    await buscarConversa(1, 7288);
    expect(chamadas.some((u) => u.includes("/kanban/tasks/"))).toBe(false);
  });

  test("buscarConversasDoContato completa cada card (caso Arnald, 30/11)", async () => {
    mockFetch({
      "/contacts/63309/conversations": { payload: [
        { id: 18536, inbox_id: 13 },
        { id: 18313, inbox_id: 11, kanban_task: { id: 10812 } },
      ] },
      "/kanban/tasks/10812": CARD,
    });
    const conversas = await buscarConversasDoContato(1, 63309);
    expect(conversas[1]!.kanban_task!["board_id"]).toBe(1);
    expect(conversas[0]!.kanban_task).toBeUndefined();
  });

  test("falha ao buscar o card mantém a conversa como veio", async () => {
    mockFetch({ "/conversations/1": { id: 1, kanban_task: { id: 999 } } });
    const c = await buscarConversa(1, 1) as Record<string, any>;
    expect(c.kanban_task).toEqual({ id: 999 });
  });
});
