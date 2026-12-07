import { describe, expect, test } from "bun:test";
import { chaveDaSemana, selecionarParaEncerrar } from "../../src/lib/limpeza-conversas.ts";

const DIA = 86_400;

describe("selecionarParaEncerrar", () => {
  const agora = 1_800_000_000;
  test("encerra só as paradas há mais de 30 dias", () => {
    const ids = selecionarParaEncerrar(
      [
        { id: 1, last_activity_at: agora - 31 * DIA },
        { id: 2, last_activity_at: agora - 29 * DIA },
        { id: 3, last_activity_at: agora - 400 * DIA },
      ],
      agora,
      new Set(),
    );
    expect(ids).toEqual([1, 3]);
  });
  test("nunca encerra conversa protegida", () => {
    const ids = selecionarParaEncerrar([{ id: 3066, last_activity_at: agora - 90 * DIA }], agora, new Set([3066]));
    expect(ids).toEqual([]);
  });
});

describe("chaveDaSemana", () => {
  test("segunda às 4h de SP gera a chave do dia", () => {
    // 07/12/2026 é segunda; 04:30 em SP = 07:30 UTC
    expect(chaveDaSemana(new Date("2026-12-07T07:30:00Z"))).toBe("limpeza-conversas:2026-12-07");
  });
  test("segunda antes das 4h de SP não roda", () => {
    expect(chaveDaSemana(new Date("2026-12-07T06:30:00Z"))).toBeNull();
  });
  test("outros dias não rodam", () => {
    expect(chaveDaSemana(new Date("2026-12-08T12:00:00Z"))).toBeNull();
  });
});
