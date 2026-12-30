import { expect, test } from "bun:test";
import { languageService } from "../src/services/language.service";
import { countTokens, fitTokens } from "../src/utils/tokenCounter";

test("tells the languages of one script apart", () => {
  const detect = (text: string) => languageService.detectLanguage(text);
  expect(detect("पौधे सूर्य के प्रकाश में अपना भोजन बनाते हैं और यह प्रकाश संश्लेषण है।")).toBe("hi");
  expect(detect("वनस्पती सूर्यप्रकाशात अन्न तयार करतात आणि ही प्रक्रिया महत्त्वाची आहे.")).toBe("mr");
  expect(detect("बिरुवाले आफ्नो खाना आफैं बनाउँछ र यो प्रक्रिया महत्त्वपूर्ण छ।")).toBe("ne");
  expect(detect("গাছ সূর্যের আলোতে খাদ্য তৈরি করে।")).toBe("bn");
  expect(detect("গছে সূৰ্যৰ পোহৰত খাদ্য প্ৰস্তুত কৰে।")).toBe("as");
  expect(detect("தாவரங்கள் உணவு தயாரிக்கின்றன")).toBe("ta");
  // One foreign word does not decide the language of a document.
  expect(detect("Plants make their own food. In Hindi this is called प्रकाश.")).toBe("en");
  expect(detect(" 12 + 3 ")).toBe("unknown");
});

test("fits text into a number of tokens without cutting a character apart", () => {
  for (const text of ["plain words again ".repeat(500), "प्रकाश संश्लेषण ".repeat(500), "🌱".repeat(3000)]) {
    const cut = fitTokens(text, 400);
    expect(countTokens(cut)).toBeLessThanOrEqual(400);
    expect(countTokens(cut)).toBeGreaterThan(390);
    expect(text.startsWith(cut)).toBe(true);
    expect(cut.isWellFormed()).toBe(true);
  }
  expect(fitTokens("short", 400)).toBe("short");
});
