import { describe, expect, it } from "vitest";
import { analyzeProject, scanSource } from "../../src/index.js";
import {
  analyzeInterpolation,
  extractInterpolationVars,
} from "../../src/locales/interpolation.js";

describe("extractInterpolationVars & analyzeInterpolation", () => {
  it("extracts double-brace and triple/unescaped i18next variables including formatted and nested paths", () => {
    expect(
      extractInterpolationVars(
        "Hello {{name}}, you have {{ count, number }} messages from {{user.sender}}, {{- html}}, {{{raw}}}."
      )
    ).toEqual(["count", "html", "name", "raw", "user.sender"]);
  });

  it("extracts single-brace ICU variables (including dotted/hyphenated names) and deduplicates repeated placeholders", () => {
    expect(
      extractInterpolationVars(
        "Welcome {firstName} {user.last-name}! Score: {score}, {firstName}"
      )
    ).toEqual(["firstName", "score", "user.last-name"]);
  });

  it("handles mixed i18next {{var}} and ICU {var} without double-counting", () => {
    expect(extractInterpolationVars("Hello {{name}}, {count} items")).toEqual([
      "count",
      "name",
    ]);
  });

  it("extracts variables from nested ICU plural, select, selectordinal, and plural+select combinations while ignoring #", () => {
    const icu =
      "{gender, select, female {{count, plural, offset:1 =0 {She has no items} one {She has # item for {user}} other {She has # items in {cartName}}}} other {{rank, selectordinal, one {#st place} other {#th place}}}}";
    expect(extractInterpolationVars(icu)).toEqual([
      "cartName",
      "count",
      "gender",
      "rank",
      "user",
    ]);
    expect(analyzeInterpolation(icu).syntaxErrors).toEqual([]);
  });

  it("ignores escaped braces in ICU single quotes and backslash escapes", () => {
    expect(
      extractInterpolationVars(
        "Literal '{ignored}' and \\{alsoIgnored\\} but real {activeVar}"
      )
    ).toEqual(["activeVar"]);
  });

  it("detects missing, extra, and reordered placeholders across locales", () => {
    const code = `export const x = t("msg") + t("reordered");`;
    const locales = {
      en: JSON.stringify({
        msg: "Hello {first} {last}",
        reordered: "{a} then {b}",
      }),
      fr: JSON.stringify({
        msg: "Bonjour {first} {extra}",
        reordered: "{b} puis {a}",
      }),
    };
    const report = analyzeProject(scanSource(code, "src/App.tsx"), locales);
    const mismatches = report.diagnostics.filter(
      (d) => d.type === "INTERPOLATION_MISMATCH"
    );

    // Reordered placeholders with identical variable sets are valid; missing/extra are flagged
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0]).toMatchObject({
      key: "msg",
      locale: "fr",
      expectedVars: ["first", "last"],
      actualVars: ["extra", "first"],
    });
  });

  it("extracts and compares rich-text XML/JSX tag placeholders while ignoring math '<'", () => {
    const base = "Read our <link>terms</link> and <bold>privacy</bold><br/> (x < y).";
    const analysis = analyzeInterpolation(base);
    expect(analysis.richTextTags).toEqual(["bold", "br", "link"]);
    expect(analysis.syntaxErrors).toEqual([]);

    const report = analyzeProject(scanSource(`t("legal");`, "src/L.tsx"), {
      en: JSON.stringify({ legal: "Accept <link>terms</link>" }),
      de: JSON.stringify({ legal: "Akzeptieren <lien>Bedingungen</lien>" }),
    });
    const mismatches = report.diagnostics.filter(
      (d) => d.type === "INTERPOLATION_MISMATCH"
    );
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0]?.expectedVars).toEqual(["<link>"]);
    expect(mismatches[0]?.actualVars).toEqual(["<lien>"]);
  });

  it("detects invalid ICU syntax (unclosed braces, unmatched '}', empty '{}', unclosed quote, missing 'other' clause) and emits INVALID_ICU_SYNTAX", () => {
    expect(analyzeInterpolation("Hello {name").syntaxErrors.length).toBeGreaterThan(0);
    expect(analyzeInterpolation("Hello name}").syntaxErrors.length).toBeGreaterThan(0);
    expect(analyzeInterpolation("Hello {}").syntaxErrors.length).toBeGreaterThan(0);
    expect(analyzeInterpolation("Hello '{unclosed").syntaxErrors.length).toBeGreaterThan(0);
    expect(
      analyzeInterpolation("{count, plural, one {# item}}").syntaxErrors
    ).toContain('ICU plural block is missing required "other" branch');

    const report = analyzeProject(scanSource(`t("bad");`, "src/B.tsx"), {
      en: JSON.stringify({ bad: "{count, plural, one {# item}}" }),
    });
    const icuDiags = report.diagnostics.filter(
      (d) => d.type === "INVALID_ICU_SYNTAX"
    );
    expect(icuDiags).toHaveLength(1);
    expect(icuDiags[0]?.severity).toBe("warning");
    expect(report.summary.invalidIcuSyntaxCount).toBe(1);
  });

  it("supports i18next $t(...) nesting with JSON options without false INVALID_ICU_SYNTAX", () => {
    const msg = 'You have $t(day, {"count": {{days}} }) left on your pro trial';
    const analysis = analyzeInterpolation(msg);
    expect(analysis.vars).toEqual(["days"]);
    expect(analysis.syntaxErrors).toEqual([]);
  });

  it("extracts single-quoted i18next double/triple-brace placeholders while preserving ICU '{...}' escapes", () => {
    expect(analyzeInterpolation("'{{appName}}'")).toEqual({
      vars: ["appName"],
      richTextTags: [],
      syntaxErrors: [],
    });
    expect(analyzeInterpolation("'{{- html}}'")).toEqual({
      vars: ["html"],
      richTextTags: [],
      syntaxErrors: [],
    });
    expect(analyzeInterpolation("'{{{rawHtml}}}'")).toEqual({
      vars: ["rawHtml"],
      richTextTags: [],
      syntaxErrors: [],
    });
    expect(analyzeInterpolation("'{name}'")).toEqual({
      vars: [],
      richTextTags: [],
      syntaxErrors: [],
    });
    expect(analyzeInterpolation("'{{a}}' and '{b}'")).toEqual({
      vars: ["a"],
      richTextTags: [],
      syntaxErrors: [],
    });
    expect(analyzeInterpolation("It's '{{appName}}'")).toEqual({
      vars: ["appName"],
      richTextTags: [],
      syntaxErrors: [],
    });
    expect(analyzeInterpolation("''{name}''")).toEqual({
      vars: ["name"],
      richTextTags: [],
      syntaxErrors: [],
    });
    expect(analyzeInterpolation("\\{escaped\\}")).toEqual({
      vars: [],
      richTextTags: [],
      syntaxErrors: [],
    });
    expect(analyzeInterpolation("'{unclosed").syntaxErrors.length).toBeGreaterThan(0);

    // Cross-locale comparison: "'{{appName}}'" in en vs "{{appName}}" in ar must match cleanly
    const report = analyzeProject(scanSource(`t("allow_dynamic_booking_tooltip");`, "src/Tip.tsx"), {
      en: JSON.stringify({ allow_dynamic_booking_tooltip: "Enable '{{appName}}' dynamic link" }),
      ar: JSON.stringify({ allow_dynamic_booking_tooltip: "تمكين رابط {{appName}} الديناميكي" }),
    });
    expect(report.diagnostics.filter((d) => d.type === "INTERPOLATION_MISMATCH")).toEqual([]);
    expect(report.diagnostics.filter((d) => d.type === "INVALID_ICU_SYNTAX")).toEqual([]);
  });
});
