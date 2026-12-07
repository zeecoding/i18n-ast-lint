import { describe, expect, it } from "vitest";
import {
  analyzeProject,
  flattenLocale,
  pruneUnusedKeys,
  scanSource,
} from "../../src/index.js";

describe("Phase 2: Real-World AST Patterns & Inline Escape Hatches", () => {
  it("1. folds static binary '+' concatenation and resolves dynamic '+' expressions via TypeResolver or prefix fallback", () => {
    const code = `
      type OrderStatus = "pending" | "shipped";
      export function PlusExamples({ status, code }: { status: OrderStatus; code: string }) {
        return (
          <div>
            <span>{t("auth." + "login")}</span>
            <span>{t("status." + status)}</span>
            <span>{t("status." + status + ".label")}</span>
            <span>{t("errors." + code)}</span>
          </div>
        );
      }
    `;

    const extracted = scanSource(code, "src/PlusExamples.tsx");
    expect(extracted.map((k) => ({ key: k.key, isDynamicPrefix: k.isDynamicPrefix }))).toEqual([
      { key: "auth.login", isDynamicPrefix: false },
      { key: "status.pending", isDynamicPrefix: false },
      { key: "status.shipped", isDynamicPrefix: false },
      { key: "status.pending.label", isDynamicPrefix: false },
      { key: "status.shipped.label", isDynamicPrefix: false },
      { key: "errors.", isDynamicPrefix: true },
    ]);
  });

  it("2. supports returnObjects: true and next-intl t.raw() subtree references without false MISSING_KEY or UNUSED_KEY", () => {
    const code = `
      import { useTranslation } from "react-i18next";
      import { useTranslations } from "next-intl";

      export function FaqSection() {
        const { t } = useTranslation();
        const tGuide = useTranslations("Guide");
        const items = t("faq.items", { returnObjects: true });
        const steps = tGuide.raw("steps");
        const missingSubtree = t("missing.section", { returnObjects: true });
        return <div>{String(items)} {String(steps)} {String(missingSubtree)}</div>;
      }
    `;

    const enJson = JSON.stringify(
      {
        faq: {
          items: [
            { q: "How does it work?", a: "Via TypeScript AST." },
            { q: "Is it fast?", a: "Yes." },
          ],
        },
        Guide: {
          steps: ["Install", "Run check"],
        },
        unused: {
          dead: "Should be flagged",
        },
      },
      null,
      2
    );

    const extracted = scanSource(code, "src/FaqSection.tsx");
    const report = analyzeProject(extracted, { en: enJson });

    const unused = report.diagnostics.filter((d) => d.type === "UNUSED_KEY");
    const missing = report.diagnostics.filter((d) => d.type === "MISSING_KEY");

    expect(unused.map((d) => d.key)).toEqual(["unused.dead"]);
    expect(missing.map((d) => d.key)).toEqual(["missing.section"]);
  });

  it("3. flattens JSON arrays (strings and objects) with accurate jsonPath indices and line/column coordinates", () => {
    const raw = [
      "{",
      '  "steps": [',
      '    "Install CLI",',
      '    "Run check"',
      "  ],",
      '  "faq": [',
      "    {",
      '      "q": "Question 1"',
      "    }",
      "  ]",
      "}",
    ].join("\n");

    const flattened = flattenLocale(raw);
    expect(flattened.values).toEqual({
      "steps.0": "Install CLI",
      "steps.1": "Run check",
      "faq.0.q": "Question 1",
    });
    expect(flattened.entries["steps.0"]).toEqual({
      value: "Install CLI",
      jsonPath: ["steps", 0],
      line: 3,
      column: 5,
    });
    expect(flattened.entries["faq.0.q"]).toEqual({
      value: "Question 1",
      jsonPath: ["faq", 0, "q"],
      line: 8,
      column: 7,
    });
  });

  it("4. tracks i18n.getFixedT(lng, ns, keyPrefix) lexical namespace bindings", () => {
    const code = `
      export function serverEmail(i18n: any) {
        const tForm = i18n.getFixedT("en", "auth", "form");
        const tCommon = i18n.getFixedT(null, "common");
        return tForm("submit") + " " + tCommon("cancel");
      }
    `;

    const extracted = scanSource(code, "src/serverEmail.ts");
    expect(extracted.map((k) => k.key)).toEqual(["auth.form.submit", "common.cancel"]);
  });

  it("5. supports customHooks and customFunctions options", () => {
    const code = `
      export function Billing({ customKey }: { customKey: string }) {
        const { t } = useAppTranslation("billing");
        return (
          <div>
            <span>{t("invoice.paid")}</span>
            <span>{translate("nav.home")}</span>
          </div>
        );
      }
    `;

    const extracted = scanSource(code, "src/Billing.tsx", {
      customHooks: ["useAppTranslation"],
      customFunctions: ["translate"],
    });
    expect(extracted.map((k) => k.key)).toEqual(["billing.invoice.paid", "nav.home"]);
  });

  it("6. respects inline i18n-ast-lint-disable-next-line (TS and JSX) and i18n-ast-lint-protect directives", () => {
    const code = `
      import { Trans } from "react-i18next";

      // i18n-ast-lint-protect status.*, billing.codes.*
      export function DynamicDashboard({ dynamicKey }: { dynamicKey: string }) {
        // i18n-ast-lint-disable-next-line
        const a = t(dynamicKey);
        return (
          <div>
            {/* i18n-ast-lint-disable-next-line */}
            <Trans i18nKey={dynamicKey} />
            {/* i18n-ast-lint-disable-next-line */}
            <span>{t(dynamicKey)}</span>
            <span>{t("home.title")}</span>
          </div>
        );
      }
    `;

    const extracted = scanSource(code, "src/DynamicDashboard.tsx");
    expect(extracted.some((k) => k.isUnresolved)).toBe(false);
    expect(
      extracted.filter((k) => k.isDynamicPrefix).map((k) => k.key).sort()
    ).toEqual(["billing.codes.", "status."]);
    expect(extracted.filter((k) => !k.isDynamicPrefix).map((k) => k.key)).toEqual([
      "home.title",
    ]);

    const enJson = JSON.stringify({
      home: { title: "Home" },
      status: { pending: "Pending" },
      billing: { codes: { err_1: "Card declined" } },
      dead: { old: "Remove me" },
    });

    const report = analyzeProject(extracted, { en: enJson });
    expect(report.diagnostics.filter((d) => d.type === "UNRESOLVED_KEY")).toHaveLength(0);
    expect(
      report.diagnostics.filter((d) => d.type === "UNUSED_KEY").map((d) => d.key)
    ).toEqual(["dead.old"]);

    const pruned = pruneUnusedKeys(enJson, ["dead.old"]);
    expect(JSON.parse(pruned)).toEqual({
      home: { title: "Home" },
      status: { pending: "Pending" },
      billing: { codes: { err_1: "Card declined" } },
    });
  });

  it("7. preserves underscore/dash dynamic template prefixes like booking_${status} without appending a spurious dot", () => {
    const code = `
      import { useTranslation } from "react-i18next";
      export function Booking({ status }: { status: string }) {
        const { t } = useTranslation("common");
        return <span>{t(\`booking_\${status}\`)}</span>;
      }
    `;
    const extracted = scanSource(code, "src/Booking.tsx");
    expect(extracted[0]?.key).toBe("common.booking_");
    expect(extracted[0]?.isDynamicPrefix).toBe(true);

    const report = analyzeProject(extracted, {
      en: JSON.stringify({
        common: {
          booking_confirmed: "Confirmed",
          booking_cancelled: "Cancelled",
          dead_key: "Unused",
        },
      }),
    });
    expect(
      report.diagnostics.filter((d) => d.type === "UNUSED_KEY").map((d) => d.key)
    ).toEqual(["common.dead_key"]);
  });
});
