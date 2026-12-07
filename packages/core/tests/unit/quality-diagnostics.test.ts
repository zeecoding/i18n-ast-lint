import { describe, expect, it } from "vitest";
import { analyzeProject, flattenLocale, scanSource } from "../../src/index.js";

describe("Phase 3: High-Signal Locale Quality Diagnostics", () => {
  it("1. EMPTY_VALUE: flags empty and whitespace-only values, skips '0'/'false' and ignoreKeys, and respects failOn.emptyValue", () => {
    const code = `
      export function Page() {
        return (
          <div>
            {t("title")}
            {t("subtitle")}
            {t("zero")}
            {t("flag")}
            {t("ignored.empty")}
          </div>
        );
      }
    `;

    const enJson = [
      "{",
      '  "title": "",',
      '  "subtitle": "   \\t\\n ",',
      '  "zero": "0",',
      '  "flag": "false",',
      '  "ignored": { "empty": "" }',
      "}",
    ].join("\n");

    const frJson = [
      "{",
      '  "title": "Titre",',
      '  "subtitle": "",',
      '  "zero": "0",',
      '  "flag": "false",',
      '  "ignored": { "empty": "" }',
      "}",
    ].join("\n");

    const extracted = scanSource(code, "src/Page.tsx");

    // Default failOn.emptyValue === false -> severity "warning"
    const warnReport = analyzeProject(
      extracted,
      { en: enJson, fr: frJson },
      { ignoreKeys: ["ignored.*"] }
    );
    const emptyDiags = warnReport.diagnostics.filter((d) => d.type === "EMPTY_VALUE");
    expect(emptyDiags.map((d) => ({ locale: d.locale, key: d.key, severity: d.severity }))).toEqual([
      { locale: "en", key: "title", severity: "warning" },
      { locale: "en", key: "subtitle", severity: "warning" },
      { locale: "fr", key: "subtitle", severity: "warning" },
    ]);
    expect(warnReport.summary.emptyValueCount).toBe(3);

    // Explicit failOn.emptyValue === true -> severity "error"
    const errReport = analyzeProject(
      extracted,
      { en: enJson, fr: frJson },
      { ignoreKeys: ["ignored.*"], failOn: { unused: true, missing: true, interpolationMismatch: true, emptyValue: true } }
    );
    expect(
      errReport.diagnostics
        .filter((d) => d.type === "EMPTY_VALUE")
        .every((d) => d.severity === "error")
    ).toBe(true);
  });

  it("2. DUPLICATE_KEY: detects duplicate sibling keys in flat and nested objects with exact line/column, without false positives across parents", () => {
    const raw = [
      "{",
      '  "title": "First",',
      '  "title": "Duplicate Root",',
      '  "auth": {',
      '    "login": "Login 1",',
      '    "login": "Login 2"',
      "  },",
      '  "footer": {',
      '    "login": "Same leaf different parent is OK"',
      "  }",
      "}",
    ].join("\n");

    const flattened = flattenLocale(raw, { filePath: "locales/en.json" });
    expect(flattened.duplicates).toEqual([
      { key: "title", line: 3, column: 3 },
      { key: "auth.login", line: 6, column: 5 },
    ]);

    const code = `
      export function App() {
        return <div>{t("title")} {t("auth.login")} {t("footer.login")}</div>;
      }
    `;
    const report = analyzeProject(scanSource(code, "src/App.tsx"), { en: raw });
    const dupDiags = report.diagnostics.filter((d) => d.type === "DUPLICATE_KEY");
    expect(dupDiags).toHaveLength(2);
    expect(dupDiags[0]).toMatchObject({
      type: "DUPLICATE_KEY",
      severity: "error",
      key: "title",
      locale: "en",
      location: { line: 3, column: 3 },
    });
    expect(dupDiags[1]).toMatchObject({
      type: "DUPLICATE_KEY",
      severity: "error",
      key: "auth.login",
      locale: "en",
      location: { line: 6, column: 5 },
    });
    expect(report.summary.duplicateKeyCount).toBe(2);
  });

  it("3. CALLSITE_INTERPOLATION_MISMATCH: catches missing/typoed placeholder arguments in t() and formatMessage() while guarding against false positives", () => {
    const code = `
      import { Trans } from "react-i18next";
      import { useIntl } from "react-intl";

      export function CallsiteChecks({ dynamicParams }: { dynamicParams: Record<string, unknown> }) {
        const intl = useIntl();
        return (
          <div>
            {/* Bad: typo 'nam' instead of 'name' */}
            <span>{t("greeting", { nam: "Alice", count: 3 })}</span>
            {/* Bad: missing 2nd arg completely */}
            <span>{t("greeting")}</span>
            {/* Bad: plural variant missing count */}
            <span>{t("cart.items")}</span>
            {/* Bad: ICU plural missing 'user' */}
            <span>{t("icu.inbox", { count: 2 })}</span>
            {/* Bad: formatMessage missing 'name' */}
            <span>{intl.formatMessage({ id: "icu.welcome" }, { nam: "Bob" })}</span>

            {/* Good: exact match */}
            <span>{t("greeting", { name: "Alice", count: 3 })}</span>
            {/* Good: plural with count */}
            <span>{t("cart.items", { count: 2 })}</span>
            {/* Good: ICU with count & user */}
            <span>{t("icu.inbox", { count: 2, user: "Alice" })}</span>
            {/* Good: formatMessage exact */}
            <span>{intl.formatMessage({ id: "icu.welcome" }, { name: "Bob" })}</span>
            {/* Good (skipped): spread object */}
            <span>{t("greeting", { ...dynamicParams })}</span>
            {/* Good (skipped): variable 2nd arg */}
            <span>{t("greeting", dynamicParams)}</span>
            {/* Good (skipped): t.has / t.raw / <Trans> */}
            <span>{String(t.has("greeting"))}</span>
            <span>{String(t.raw("greeting"))}</span>
            <Trans i18nKey="greeting">Hello <strong>Alice</strong></Trans>
          </div>
        );
      }
    `;

    const enJson = JSON.stringify({
      greeting: "Hello {{name}}, {{count}} msgs",
      cart: {
        items_one: "{{count}} item",
        items_other: "{{count}} items",
      },
      icu: {
        inbox: "{count, plural, one {# item for {user}} other {# items for {user}}}",
        welcome: "Welcome {name}",
      },
    });

    const extracted = scanSource(code, "src/CallsiteChecks.tsx");
    const report = analyzeProject(extracted, { en: enJson });

    const callsiteDiags = report.diagnostics.filter(
      (d) => d.type === "CALLSITE_INTERPOLATION_MISMATCH"
    );
    expect(callsiteDiags.map((d) => ({ key: d.key, expectedVars: d.expectedVars, actualVars: d.actualVars, severity: d.severity }))).toEqual([
      {
        key: "greeting",
        expectedVars: ["count", "name"],
        actualVars: ["count", "nam"],
        severity: "warning",
      },
      {
        key: "greeting",
        expectedVars: ["count", "name"],
        actualVars: [],
        severity: "warning",
      },
      {
        key: "cart.items",
        expectedVars: ["count"],
        actualVars: [],
        severity: "warning",
      },
      {
        key: "icu.inbox",
        expectedVars: ["count", "user"],
        actualVars: ["count"],
        severity: "warning",
      },
      {
        key: "icu.welcome",
        expectedVars: ["name"],
        actualVars: ["nam"],
        severity: "warning",
      },
    ]);
    expect(report.summary.callsiteMismatchCount).toBe(5);
  });

  it("4. globalInterpolationVars: suppresses CALLSITE_INTERPOLATION_MISMATCH for globally injected vars while still enforcing cross-locale INTERPOLATION_MISMATCH", () => {
    const code = `
      export function Page() {
        return (
          <div>
            <span>{t("brand.welcome")}</span>
            <span>{t("brand.short", { user: "Alice" })}</span>
            <span>{t("brand.missingOther")}</span>
          </div>
        );
      }
    `;
    const locales = {
      en: JSON.stringify({
        brand: {
          welcome: "Welcome to {{appName}}",
          short: "Hi {{user}} from {{appName.short}}",
          missingOther: "Welcome to {{appName}}, {{role}}",
        },
      }),
      ar: JSON.stringify({
        brand: {
          welcome: "مرحبا بكم في", // Intentionally missing {{appName}} -> INTERPOLATION_MISMATCH must still fire!
          short: "مرحبا {{user}} من {{appName.short}}",
          missingOther: "مرحبا {{appName}}, {{role}}",
        },
      }),
    };

    const report = analyzeProject(scanSource(code, "src/Page.tsx"), locales, {
      globalInterpolationVars: ["appName"],
    });

    const callsiteDiags = report.diagnostics.filter(
      (d) => d.type === "CALLSITE_INTERPOLATION_MISMATCH"
    );
    expect(callsiteDiags).toHaveLength(1);
    expect(callsiteDiags[0]?.key).toBe("brand.missingOther");

    // Cross-locale INTERPOLATION_MISMATCH must still check {{appName}}
    const interpDiags = report.diagnostics.filter(
      (d) => d.type === "INTERPOLATION_MISMATCH"
    );
    expect(interpDiags).toHaveLength(1);
    expect(interpDiags[0]).toMatchObject({
      key: "brand.welcome",
      locale: "ar",
      expectedVars: ["appName"],
      actualVars: [],
    });
  });
});
