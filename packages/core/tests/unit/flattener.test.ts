import { describe, expect, it } from "vitest";
import { analyzeProject, scanSource } from "../../src/index.js";
import {
  LocaleParseError,
  flattenLocale,
  hasPluralVariantsInLocale,
  isPluralVariantOfUsedKey,
  stripPluralSuffix,
} from "../../src/locales/flattener.js";

describe("flattenLocale", () => {
  it("flattens nested JSON objects and stores exact jsonPath and line/column locations", () => {
    const raw = [
      "{",
      '  "auth": {',
      '    "login": "Sign in",',
      '    "nested": {',
      '      "cta": "Continue"',
      "    }",
      "  },",
      '  "auth.v2": {',
      '    "login.btn": "Log in v2"',
      "  }",
      "}",
    ].join("\n");

    const flattened = flattenLocale(raw);

    expect(flattened.values).toEqual({
      "auth.login": "Sign in",
      "auth.nested.cta": "Continue",
      "auth.v2.login.btn": "Log in v2",
    });

    expect(flattened.entries["auth.login"]).toEqual({
      value: "Sign in",
      jsonPath: ["auth", "login"],
      line: 3,
      column: 5,
    });

    // Keys containing literal dots keep their exact 2-segment jsonPath
    expect(flattened.entries["auth.v2.login.btn"]).toEqual({
      value: "Log in v2",
      jsonPath: ["auth.v2", "login.btn"],
      line: 9,
      column: 5,
    });
  });

  it("preserves flattened-key collisions without silent overwrite and emits KEY_COLLISION diagnostics", () => {
    const raw = [
      "{",
      '  "auth.login": "Literal key",',
      '  "auth": {',
      '    "login": "Nested key"',
      "  }",
      "}",
    ].join("\n");

    const flattened = flattenLocale(raw, { filePath: "locales/en.json" });

    // First entry is NOT overwritten
    expect(flattened.values["auth.login"]).toBe("Literal key");
    expect(flattened.entries["auth.login"]?.jsonPath).toEqual(["auth.login"]);

    // Both entries are preserved in allEntries and recorded in collisions
    expect(flattened.allEntries).toHaveLength(2);
    expect(flattened.allEntries?.map((e) => e.jsonPath)).toEqual([
      ["auth.login"],
      ["auth", "login"],
    ]);
    expect(flattened.collisions).toHaveLength(1);
    expect(flattened.collisions?.[0]).toEqual({
      key: "auth.login",
      entries: [
        { value: "Literal key", jsonPath: ["auth.login"], line: 2, column: 3 },
        { value: "Nested key", jsonPath: ["auth", "login"], line: 4, column: 5 },
      ],
    });

    const report = analyzeProject(scanSource(`export const x = t("auth.login");`, "src/A.tsx"), {
      en: raw,
    });
    const colDiags = report.diagnostics.filter((d) => d.type === "KEY_COLLISION");
    expect(colDiags).toHaveLength(1);
    expect(colDiags[0]).toMatchObject({
      type: "KEY_COLLISION",
      severity: "error",
      key: "auth.login",
      locale: "en",
      location: { line: 4, column: 5 },
    });
    expect(report.summary.keyCollisionCount).toBe(1);
  });

  it("supports custom keySeparator without false collisions when separator differs", () => {
    const raw = JSON.stringify({
      "auth.login": "Literal dot",
      auth: { login: "Nested" },
    });

    const colonFlat = flattenLocale(raw, { keySeparator: ":" });
    expect(colonFlat.collisions).toEqual([]);
    expect(colonFlat.values).toEqual({
      "auth.login": "Literal dot",
      "auth:login": "Nested",
    });
  });

  it("throws LocaleParseError with line and column on invalid JSON, empty input, or non-object root", () => {
    const malformed = '{\n  "auth": {\n    "login": "Sign in",\n  }\n}';
    let err: unknown;
    try {
      flattenLocale(malformed, { filePath: "locales/en.json" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(LocaleParseError);
    expect((err as LocaleParseError).line).toBeGreaterThan(1);
    expect((err as LocaleParseError).message).toContain("line ");

    expect(() => flattenLocale("")).toThrowError(LocaleParseError);
    expect(() => flattenLocale("   ")).toThrowError(LocaleParseError);
    expect(() => flattenLocale("[]")).toThrowError(LocaleParseError);
    expect(() => flattenLocale('"just a string"')).toThrowError(LocaleParseError);
    expect(() => flattenLocale('{ /* comment */ "a": "b" }')).toThrowError(LocaleParseError);
  });

  it("handles empty objects, nested arrays, unicode/escaped keys, numeric/boolean/empty values, and deep nesting", () => {
    const edgeRaw = JSON.stringify({
      emptyObj: {},
      unicode: { "日本語_🔑": "Hello 世界", "quote\"key": "Escaped" },
      nums: 42,
      bool: false,
      emptyStr: "",
      matrix: [["a", "b"], [{ inner: true }]],
    });

    const flat = flattenLocale(edgeRaw);
    expect(flat.values).toEqual({
      "unicode.日本語_🔑": "Hello 世界",
      'unicode.quote"key': "Escaped",
      nums: "42",
      bool: "false",
      emptyStr: "",
      "matrix.0.0": "a",
      "matrix.0.1": "b",
      "matrix.1.0.inner": "true",
    });

    // Deeply nested JSON (500 levels) must not stack-overflow
    let deepJson = '{"leaf":"bottom"}';
    for (let i = 0; i < 500; i++) {
      deepJson = `{"n":${deepJson}}`;
    }
    const deepFlat = flattenLocale(deepJson);
    const keys = Object.keys(deepFlat.values);
    expect(keys).toHaveLength(1);
    expect(deepFlat.values[keys[0]!]).toBe("bottom");
    expect(deepFlat.entries[keys[0]!]?.jsonPath).toHaveLength(501);
  });

  it("identifies plural suffixes and links plural variants to used base keys", () => {
    const usedKeys = new Set(["cart.items", "notifications.count"]);

    expect(stripPluralSuffix("cart.items_one")).toBe("cart.items");
    expect(stripPluralSuffix("cart.items_other")).toBe("cart.items");
    expect(stripPluralSuffix("cart.items_zero")).toBe("cart.items");
    expect(stripPluralSuffix("cart.items")).toBeUndefined();

    expect(isPluralVariantOfUsedKey("cart.items_one", usedKeys)).toBe(true);
    expect(isPluralVariantOfUsedKey("cart.items_other", usedKeys)).toBe(true);
    expect(isPluralVariantOfUsedKey("cart.other_key_one", usedKeys)).toBe(false);

    const localeValues = {
      "cart.items_one": "{{count}} item",
      "cart.items_other": "{{count}} items",
    };
    expect(hasPluralVariantsInLocale("cart.items", localeValues)).toBe(true);
    expect(hasPluralVariantsInLocale("cart.empty", localeValues)).toBe(false);
  });
});
