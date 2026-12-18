import { describe, expect, test } from "bun:test";
import { dividirNoAnuncio, dividirNoAnuncioDeAudio, RE_ANUNCIO_IMAGEM } from "../../src/graphs/main-agent/graph.ts";

describe("dividirNoAnuncioDeAudio", () => {
  test("o texto até o anúncio vai antes do áudio e o resto depois (conv 9614)", () => {
    const r = dividirNoAnuncioDeAudio(
      "Eu estou bem também, obrigado por perguntar. Vi que você está cursando Farmácia. Vou te mandar um áudio que explica como a mentoria pode te ajudar. Como está sua rotina hoje?",
    );
    expect(r.antes).toBe("Eu estou bem também, obrigado por perguntar. Vi que você está cursando Farmácia. Vou te mandar um áudio que explica como a mentoria pode te ajudar.");
    expect(r.depois).toBe("Como está sua rotina hoje?");
  });

  test("\"outro áudio\" também separa", () => {
    const r = dividirNoAnuncioDeAudio("Sem rotina fica difícil. Vou te mandar outro áudio que explica isso.");
    expect(r.antes).toBe("Sem rotina fica difícil. Vou te mandar outro áudio que explica isso.");
    expect(r.depois).toBe("");
  });

  test("sem anúncio, nada muda", () => {
    expect(dividirNoAnuncioDeAudio("Como está sua rotina?")).toEqual({ antes: "", depois: "Como está sua rotina?" });
  });
});

describe("anúncio da imagem de entregáveis", () => {
  test("a frase do roteiro escrita como resposta é reconhecida e vai inteira antes da imagem (conv 19494)", () => {
    const texto = "Então deixa eu te mostrar tudo que tá incluso, vou te mandar uma imagem e já te explico.";
    expect(RE_ANUNCIO_IMAGEM.test(texto)).toBe(true);
    expect(dividirNoAnuncio(texto, [RE_ANUNCIO_IMAGEM])).toEqual({ antes: texto, depois: "" });
  });

  test("segurar o preço mostrando o que está incluso também conta como anúncio", () => {
    expect(RE_ANUNCIO_IMAGEM.test("Já já te passo os valores, deixa eu só te mostrar o que tá incluso")).toBe(true);
  });

  test("conversa comum não dispara", () => {
    for (const t of ["Você já teve algum acompanhamento assim antes?", "Posso te mandar um vídeo rapidinho?", "O que está incluso no plano anual?"]) {
      expect(RE_ANUNCIO_IMAGEM.test(t)).toBe(false);
    }
  });
});
