import { expect, test } from "bun:test";
import { TranslationService } from "../src/services/translation.service";

const options = { srcLang: "eng_Latn", tgtLang: "hin_Deva" };
const noCloud = { url: "", translate: null as never };

test("a sentence the model returns nothing for stays as it was", async () => {
  const local = { translate: async (texts: string[]) => texts.map((t) => (t.startsWith("Lost") ? "" : "ठीक")) };
  const service = new TranslationService(local, noCloud);
  expect(await service.translate("Kept here. Lost here.", options)).toBe("ठीक Lost here.");
});

test("a lost emoji is put back by translating around it", async () => {
  const local = { translate: async (texts: string[]) => texts.map((t) => `<${t.replace(/\s*\[\d+\]/g, "")}>`) };
  const service = new TranslationService(local, noCloud);
  expect(await service.translate("Plants 🌱 grow.", options)).toBe("<Plants> 🌱 <grow.>");
});
