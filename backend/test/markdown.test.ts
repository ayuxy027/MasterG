import { expect, test } from "bun:test";
import { keepsSpans, segmentMarkdown, splitAtSpans } from "../src/utils/markdown";
const upper = (md: string) => { const s = segmentMarkdown(md); return s.render(s.sentences.map((x) => x.text.toUpperCase())); };

test("structure survives and only words are translated", () => {
  const md = `# Light energy

## What it is
Plants make food. They use $E = mc^2$ and \`x_1\` daily!

- **Term**: a pigment
- **Term:** a pigment
  1. nested item
- [ ] task item
> quoted text

---

| Name | Formula |
|------|:-------:|
| Water | H2O |

\`\`\`js
let keep = 1;
\`\`\`
$$
\\frac{a}{b}
$$
**Whole bold**
Glucose C6H12O6 and CO2 at https://a.in/x?y=1.
12.5 + 3 = 15.5`;
  expect(upper(md)).toBe(`# LIGHT ENERGY

## WHAT IT IS
PLANTS MAKE FOOD. THEY USE $E = mc^2$ AND \`x_1\` DAILY!

- **TERM**: A PIGMENT
- **TERM:** A PIGMENT
  1. NESTED ITEM
- [ ] TASK ITEM
> QUOTED TEXT

---

| NAME | FORMULA |
|------|:-------:|
| WATER | H2O |

\`\`\`js
let keep = 1;
\`\`\`
$$
\\frac{a}{b}
$$
**WHOLE BOLD**
GLUCOSE C6H12O6 AND CO2 AT https://a.in/x?y=1.
12.5 + 3 = 15.5`);
});
test("partial translations fall back to the original", () => {
  const s = segmentMarkdown("One is here. Two is **bold** here.\n\nThree $x$ is here.");
  expect(s.sentences).toHaveLength(3);
  expect(s.render([undefined, "दो"])).toBe("One is here. दो\n\nThree $x$ is here.");
});
test("lost markers are detected and repaired by pieces", () => {
  const [x] = segmentMarkdown("The value $a$ is less than $b$ here.").sentences;
  expect(keepsSpans("मान [1] से [ 2 ] कम", x.spans)).toBe(true);
  expect(keepsSpans("[2] मान [1]", x.spans)).toBe(true);
  expect(keepsSpans("मान [1] कम", x.spans)).toBe(false);
  expect(keepsSpans("[1] [1] [2]", x.spans)).toBe(false);
  const { pieces, join } = splitAtSpans(x);
  expect(pieces).toEqual(["The value", "is less than", "here."]);
  expect(join(["अ", "ब", "स"])).toBe("अ [1] ब [2] स");
});
test("text with prices, stars, brackets, citations and empty input is safe", () => {
  expect(upper("It costs $5 or $10 today.")).toBe("IT COSTS $5 OR $10 TODAY.");
  expect(upper("Use 2 * 3 * 4 now. See [1] and [note](http://a.b/c).")).toBe("USE 2 * 3 * 4 NOW. SEE [1] AND NOTE.");
  expect(upper("")).toBe(""); expect(upper("NCERT and CBSE books")).toBe("NCERT AND CBSE BOOKS");
  expect(segmentMarkdown("NCERT and CBSE").sentences[0].spans).toEqual([]);
});
test("no slow regex on hostile input", () => {
  const t = performance.now();
  for (const c of ["*", "$", "[", "`", "- ", "|", "A", "_", "a. ", "> "]) segmentMarkdown(c.repeat(25000));
  expect(performance.now() - t).toBeLessThan(1500);
});
test("emoji and signs the model cannot write are kept out of its way", () => {
  const md = "Great job 👍🏽 team 🇮🇳 and ∑ of all 🌱 parts.";
  const [x] = segmentMarkdown(md).sentences;
  expect(x.text).toBe("Great job [1] team [2] and [3] of all [4] parts.");
  expect(upper(md)).toBe("GREAT JOB 👍🏽 TEAM 🇮🇳 AND ∑ OF ALL 🌱 PARTS.");
});
test("a very long sentence is cut into pieces the model can read whole", () => {
  const md = "Start $a$ here, " + "the cell has a wall, a membrane and $b$ nucleus, ".repeat(80) + "end.";
  const { sentences } = segmentMarkdown(md);
  expect(sentences.length).toBeGreaterThan(5);
  for (const { text, spans } of sentences) {
    expect(text.length).toBeLessThanOrEqual(600);
    expect(keepsSpans(text, spans)).toBe(true);
  }
  expect(upper(md)).toBe(md.toUpperCase().replaceAll("$A$", "$a$").replaceAll("$B$", "$b$"));
});
test("Urdu, Santali and Manipuri sentences are told apart", () => {
  for (const md of ["یہ پودا ہے۔ وہ پانی ہے۔", "ᱱᱚᱶᱟ ᱫᱟᱨᱮ ᱠᱟᱱᱟ ᱾ ᱱᱚᱶᱟ ᱫᱟᱜ ᱠᱟᱱᱟ", "ꯃꯁꯤ ꯎꯄꯥꯜꯅꯤ꯫ ꯃꯁꯤ ꯏꯁꯤꯡꯅꯤ꯫"]) {
    expect(segmentMarkdown(md).sentences.length).toBeGreaterThanOrEqual(2);
  }
});
