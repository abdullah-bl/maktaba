// Golden cases shared with worker/tests/test_text.py: the backend's Arabic rules must
// match the worker's exactly (docs/WORKER_API.md §4).
import { describe, expect, test } from "bun:test";
import golden from "./arabic-golden.json";
import { detectLanguage, lexicalQuery, normalize } from "../onebase/lib/arabic";

describe("normalize", () => {
  for (const [input, want] of golden.normalize as [string, string][]) {
    test(input, () => expect(normalize(input)).toBe(want));
  }
});

describe("lexicalQuery", () => {
  for (const [input, want] of golden.lexical as [string, string[]][]) {
    test(input, () => expect(lexicalQuery(input).terms).toEqual(want));
  }
  test("caps the query at 16 terms", () => {
    const many = Array.from({ length: 30 }, (_, i) => `كلمة${i}`).join(" ");
    expect(lexicalQuery(many).terms.length).toBe(16);
  });
});

describe("detectLanguage", () => {
  for (const [input, want] of golden.language as [string, "ar" | "en" | "mixed"][]) {
    test(input, () => expect(detectLanguage(input)).toBe(want));
  }
});
