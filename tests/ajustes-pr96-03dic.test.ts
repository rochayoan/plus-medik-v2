import { describe, expect, it } from "vitest";
import { isAlliedLabMessage } from "../src/agent/pipeline.js";
import { quoteStudiesTool } from "../src/agent/tools.js";
import { normalizeStudyKey } from "../src/consensus.js";
import type { CatalogStudy } from "../src/types.js";
import { routeResultsMessage } from "../src/results-silence.js";
import { splitStudyMentions } from "../src/study-mentions.js";

// Ajustes al PR #96 (03-dic), medidos con scripts/sonda-pr96.mts y los escenarios pr96-*: cada regla con lo que SÍ la activa y lo que NO (frases parecidas de clientes normales).

describe("C4: una clase o un método en la línea siguiente completa el estudio de la línea anterior", () => {
  it("lo completa cuando el estudio está justo arriba", () => {
    expect(splitStudyMentions("beta hcg\ncuantitativa")).toEqual(["beta hcg cuantitativa"]);
    expect(splitStudyMentions("Toxoplasma\nIgG")).toEqual(["toxo igg"]);
    expect(splitStudyMentions("Rubeola\nIgM")).toEqual(["rubeola igm"]);
    expect(splitStudyMentions("Toxoplasma\nIgG y IgM")).toEqual(["toxo igg", "toxo igm"]);
    expect(splitStudyMentions("vih\nes la elisa")).toEqual(["hiv elisa"]);
  });

  it("si el estudio de arriba ya traía su clase, agrega la otra sin quitar la primera", () => {
    expect(splitStudyMentions("Toxoplasma IgG\nIgM")).toEqual(["toxo igg", "toxo igm"]);
  });

  it("sin estudio antes, la clase queda pendiente para el siguiente (caso real del 01-dic)", () => {
    expect(splitStudyMentions("Eliza igg y Igm me dice su costo\nHepatitis\nB")).toEqual(["hepatitis b igg elisa", "hepatitis b igm elisa"]);
  });

  it("no toca listas normales ni estudios en líneas separadas", () => {
    expect(splitStudyMentions("hemograma\nglucosa\ncreatinina")).toEqual(["hemograma", "glucosa", "creatinina"]);
    expect(splitStudyMentions("hepatitis\na")).toEqual(["hepatitis a"]);
    expect(splitStudyMentions("vitamina\nd")).toEqual(["vitamina d"]);
  });
});

describe("C6: «tb» es tuberculosis sola o con su clase; delante de otro estudio es «también»", () => {
  it("tuberculosis", () => {
    expect(splitStudyMentions("tb")).toEqual(["tuberculosis"]);
    expect(splitStudyMentions("solo la tb IgG y IgM")).toEqual(["tuberculosis igg", "tuberculosis igm"]);
    expect(splitStudyMentions("tb elisa")).toEqual(["tuberculosis elisa"]);
    expect(splitStudyMentions("prueba de tb")).toEqual(["tuberculosis"]);
    expect(splitStudyMentions("tbc")).toEqual(["tuberculosis"]);
  });

  it("también: no pierde el estudio ni ofrece tuberculosis", () => {
    expect(splitStudyMentions("hemograma y tb glucosa")).toEqual(["hemograma", "glucosa"]);
    expect(splitStudyMentions("quiero glucosa, tb el perfil lipidico")).toEqual(["quiero glucosa", "perfil lipidico"]);
    expect(splitStudyMentions("hemograma, tb urea")).toEqual(["hemograma", "urea"]);
  });
});

describe("C2: solo es «su resultado» si pide que le envíen algo suyo", () => {
  it("sí es resultado", () => {
    expect(routeResultsMessage("Necesito urgente el lab de helicobacter pilori elisa, me lo envía por este medio")).toBe("READY_CHECK");
    expect(routeResultsMessage("mándamelo por aquí porfa")).toBe("READY_CHECK");
    expect(routeResultsMessage("mis laboratorios me los pueden pasar por aquí")).toBe("READY_CHECK");
    expect(routeResultsMessage("Me lo pasa por PDF por fa")).toBe("READY_CHECK");
  });

  it("no es resultado: pagos, preguntas generales y clientes que mandan algo", () => {
    expect(routeResultsMessage("me lo pasas por aquí el número para depositar")).toBe("NORMAL");
    expect(routeResultsMessage("pásamelo el número de cuenta")).toBe("NORMAL");
    expect(routeResultsMessage("¿me pasas el QR para transferir?")).toBe("NORMAL");
    expect(routeResultsMessage("el laboratorio atiende por aquí?")).toBe("NORMAL");
    expect(routeResultsMessage("¿por aquí atiende el laboratorio?")).toBe("NORMAL");
    expect(routeResultsMessage("Por aquí te paso la orden")).toBe("NORMAL");
    expect(routeResultsMessage("Por aquí le mando la lista de estudios")).toBe("NORMAL");
  });
});

describe("C11: un panel no se ofrece por parecido si hay un estudio suelto; si solo hay paneles, sí", () => {
  let n = 0;
  const study = (name: string, priceBs: number): CatalogStudy =>
    ({ id: `p${++n}`, code: null, name, normalizedName: normalizeStudyKey(name), normalizedAliases: [], priceBs, active: true, category: null, sampleType: null, turnaroundText: "24 horas", preparationText: null }) as unknown as CatalogStudy;
  const ofrecido = async (catalog: CatalogStudy[], texto: string): Promise<string> => {
    const tool = quoteStudiesTool({ loadCatalog: async () => catalog });
    const result = (await tool.run({ studies: [texto] } as never, { now: new Date(), patientText: texto } as never)) as { blocks?: string[] };
    return (result.blocks ?? []).join("\n");
  };

  it("solo existen paneles con esa palabra (leishmaniasis, tricomonas): se ofrecen como opción, no van a la doctora", async () => {
    const catalog = [study("PANEL DE FIEBRE TROPICAL RT-qPCR (21 PATOGENOS) VIRUS: Dengue PARASITOS: Leishmania", 1200), study("GLUCOSA", 30)];
    expect(await ofrecido(catalog, "leishmaniasis")).toContain("PANEL DE FIEBRE TROPICAL");
  });

  it("hay un estudio suelto entre lo parecido: el panel no se ofrece", async () => {
    const catalog = [study("CLOSTRIDIUM DIFFICILE TOXINA A Y B", 180), study("PANEL GASTROINTESTINAL TOXINA VIRAL", 1300)];
    const texto = await ofrecido(catalog, "toxina");
    expect(texto).toContain("CLOSTRIDIUM");
    expect(texto).not.toContain("PANEL GASTROINTESTINAL");
  });
});

describe("C3: preguntar si ofrecen convenio no es un aliado", () => {
  it("un posible cliente que pregunta recibe respuesta", () => {
    expect(isAlliedLabMessage("¿Hacen precio de convenio para empresas?")).toBe(false);
    expect(isAlliedLabMessage("¿Tienen tarifa de convenio para clínicas?")).toBe(false);
    expect(isAlliedLabMessage("¿Tienen convenio con la Caja Nacional?")).toBe(false);
    expect(isAlliedLabMessage("Doctora, le voy a enviar la muestra de mi paciente para análisis")).toBe(false);
  });

  it("los aliados reales siguen en silencio", () => {
    expect(isAlliedLabMessage("Precio Madrid porfa")).toBe(true);
    expect(isAlliedLabMessage("precio convenio porfa")).toBe(true);
    expect(isAlliedLabMessage("Le voy a enviar una muestra\nFECHA DE RECEPCIÓN: 02/12\nCÓDIGO: 123\nPROCEDENCIA: Lab Ejemplo\nANÁLISIS: TSH")).toBe(true);
  });
});
