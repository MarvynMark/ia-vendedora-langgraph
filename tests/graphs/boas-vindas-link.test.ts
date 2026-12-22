import { describe, test, expect } from "bun:test";
import {
  linkOnboarding, templateBoasVindas, mensagemBoasVindas,
  LINK_ONBOARDING, LINK_ONBOARDING_ESTRATEGIA, LINK_ONBOARDING_MEDICO,
  TEMPLATES_ONBOARDING_SINCRONIZADOS, TEMPLATE_MEDICO_SINCRONIZADO,
} from "../../src/graphs/follow-up/graph.ts";
import { CONTEUDO_TEMPLATES, TEMPLATE_META } from "../../src/lib/templates.ts";

const PADRAO = "https://lp.mentoriavestigium.com.br/onboarding";
const ESTRATEGIA = "https://lp.mentoriavestigium.com.br/onboarding-estrategia";
const MEDICO = "https://lp.mentoriavestigium.com.br/onboarding-medico";

describe("linkOnboarding", () => {
  test("links apontam para os atalhos do site", () => {
    expect(LINK_ONBOARDING).toBe(PADRAO);
    expect(LINK_ONBOARDING_ESTRATEGIA).toBe(ESTRATEGIA);
    expect(LINK_ONBOARDING_MEDICO).toBe(MEDICO);
  });

  test("plano de Perito Criminal comum → onboarding sem Estratégia", () => {
    const description = "💳 - Plano: Mentoria Vestigium - Perito Criminal - 6 meses\nboas-vindas: enviado";
    expect(linkOnboarding(description)).toBe(PADRAO);
  });

  test("plano com Estratégia no nome (com e sem acento) → onboarding com Estratégia", () => {
    expect(linkOnboarding("💳 - Plano: Mentoria Vestigium + Estratégia - 12 meses")).toBe(ESTRATEGIA);
    expect(linkOnboarding("💳 - Plano: Mentoria Vestigium Estrategia Anual")).toBe(ESTRATEGIA);
  });

  test("plano Premium → onboarding com Estratégia", () => {
    expect(linkOnboarding("💳 - Plano: Mentoria Vestigium - Perito Criminal - PREMIUM")).toBe(ESTRATEGIA);
  });

  test("médico legista → onboarding de médico, mesmo com Estratégia ou Premium no nome", () => {
    expect(linkOnboarding("💳 - Plano: Mentoria Vestigium - Médico Legista - 12 meses")).toBe(MEDICO);
    expect(linkOnboarding("💳 - Plano: Mentoria Vestigium - Medico Legista")).toBe(MEDICO);
    expect(linkOnboarding("💳 - Plano: Mentoria Vestigium - Médico Legista + Estratégia PREMIUM")).toBe(MEDICO);
  });

  test("description sem linha de plano → onboarding sem Estratégia", () => {
    expect(linkOnboarding("followup-templates: 2\nboas-vindas: enviado")).toBe(PADRAO);
    expect(linkOnboarding("")).toBe(PADRAO);
  });

  test("palavras fora da linha do plano não mudam o link", () => {
    // O lead pode ter escrito "sou médico" ou "estudo pelo Estratégia" numa anotação do card.
    const description = "Lead é médico e estuda pelo Estratégia\n💳 - Plano: Mentoria Vestigium - Perito Criminal - Anual";
    expect(linkOnboarding(description)).toBe(PADRAO);
  });
});

describe("templateBoasVindas", () => {
  test("cada link usa um template que leva ao mesmo destino", () => {
    if (TEMPLATES_ONBOARDING_SINCRONIZADOS) {
      expect(templateBoasVindas(PADRAO)).toBe("boas_vindas_onboarding");
      expect(templateBoasVindas(ESTRATEGIA)).toBe("boas_vindas_onboarding_estrat");
    } else {
      // Ponte: os antigos redirecionam (primeiros-passos-medico → onboarding com Estratégia).
      expect(templateBoasVindas(PADRAO)).toBe("boas_vindas_perito");
      expect(templateBoasVindas(ESTRATEGIA)).toBe("boas_vindas_medico");
    }
  });

  test("médico usa o template próprio só depois de sincronizado", () => {
    expect(templateBoasVindas(MEDICO)).toBe(
      TEMPLATE_MEDICO_SINCRONIZADO ? "boas_vindas_onboarding_medico" : templateBoasVindas(ESTRATEGIA),
    );
  });

  test("templates novos: texto do CRM igual ao texto livre e mesmo link", () => {
    const novos = { boas_vindas_onboarding: PADRAO, boas_vindas_onboarding_estrat: ESTRATEGIA, boas_vindas_onboarding_medico: MEDICO } as const;
    for (const [nome, link] of Object.entries(novos)) {
      expect(CONTEUDO_TEMPLATES[nome as keyof typeof CONTEUDO_TEMPLATES]).toBe(mensagemBoasVindas("[Nome]", link));
      expect(TEMPLATE_META[nome]?.bodyVars).toBe(1);
    }
  });

  test("a mensagem não promete matrícula liberada", () => {
    expect(mensagemBoasVindas("Ana", PADRAO)).not.toContain("matrícula");
  });
});
