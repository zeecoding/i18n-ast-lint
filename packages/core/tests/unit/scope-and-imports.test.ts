import { describe, expect, it } from "vitest";
import { analyzeProject, scanSource, scanSourceDetailed } from "../../src/index.js";

describe("Phase 1: Lexical Scope, Shadowing, Import Aliases & Framework APIs", () => {
  it("1. isolates block-scoped useTranslation bindings and prevents leakage to sibling statements", () => {
    const code = `
      import { useTranslation } from "react-i18next";

      function Component() {
        {
          const { t } = useTranslation("auth");
          t("login");
        }

        // Must not inherit the inner block's translation binding.
        t("unrelated");
      }
    `;

    const extracted = scanSource(code, "src/Component.tsx");
    expect(extracted.map((k) => k.key)).toEqual(["auth.login", "unrelated"]);
  });

  it("2. isolates scopes across function declarations, arrows, expressions, class methods, accessors, constructors, catch, loops, and switch cases", () => {
    const code = `
      import { useTranslation } from "react-i18next";

      class View {
        constructor() {
          const { t } = useTranslation("ctor");
          t("init");
        }
        get label() {
          const { t } = useTranslation("getter");
          return t("title");
        }
        set label(v: string) {
          const { t } = useTranslation("setter");
          t("updated");
        }
        render() {
          const { t } = useTranslation("method");
          return t("body");
        }
      }

      const fnExpr = function () {
        const { t } = useTranslation("fnexpr");
        return t("x");
      };

      const arrow = () => {
        const { t } = useTranslation("arrow");
        return t("y");
      };

      function withBlocks(flag: number) {
        try {
          throw new Error("boom");
        } catch (t) {
          // catch variable 't' shadows translation fn
          t("not_a_key");
        }

        switch (flag) {
          case 1: {
            const { t } = useTranslation("case1");
            t("one");
            break;
          }
          case 2:
            t("root_case2");
            break;
        }

        for (let i = 0; i < 1; i++) {
          const { t } = useTranslation("loop");
          t("item");
        }

        t("outer_root");
      }
    `;

    const extracted = scanSource(code, "src/Scopes.tsx");
    expect(extracted.map((k) => k.key)).toEqual([
      "ctor.init",
      "getter.title",
      "setter.updated",
      "method.body",
      "fnexpr.x",
      "arrow.y",
      "case1.one",
      "root_case2",
      "loop.item",
      "outer_root",
    ]);
  });

  it("3. preserves outer namespace in nested functions while allowing inner shadowing", () => {
    const code = `
      import { useTranslation } from "react-i18next";

      export function Outer() {
        const { t } = useTranslation("outer");
        const renderItem = () => t("item");
        const renderOther = () => {
          const { t } = useTranslation("inner");
          return t("sub");
        };
        return renderItem() + renderOther() + t("done");
      }
    `;

    const extracted = scanSource(code, "src/Nested.tsx");
    expect(extracted.map((k) => k.key)).toEqual([
      "outer.item",
      "inner.sub",
      "outer.done",
    ]);
  });

  it("4. respects JavaScript var hoisting within a function scope while isolating across functions", () => {
    const code = `
      import { useTranslation } from "react-i18next";

      function Hoisted() {
        if (true) {
          var { t } = useTranslation("hoisted");
        }
        return t("key");
      }

      function Sibling() {
        return t("sibling_key");
      }
    `;

    const extracted = scanSource(code, "src/Hoist.tsx");
    expect(extracted.map((k) => k.key)).toEqual(["hoisted.key", "sibling_key"]);
  });

  it("5. ignores unrelated functions named t, numeric t(10, 20), shadowed locals, non-i18n imports, and formatter.formatMessage", () => {
    const code = `
      import { t as lodashT } from "unrelated-pkg";

      function calculate(t: number) {
        return t(10, 20);
      }

      function unannotatedNumeric() {
        return t(10, 20);
      }

      function localShadow() {
        const t = (n: number) => n * 2;
        return t("not_a_translation");
      }

      function formatMessageShadow(formatter: { formatMessage: (s: string) => string }) {
        formatter.formatMessage("Hello");
        formatter.formatMessage({ id: "not.react.intl" });
      }

      function externalPkgShadow() {
        return lodashT("ignored");
      }
    `;

    const extracted = scanSource(code, "src/Unrelated.ts");
    expect(extracted).toEqual([]);
  });

  it("6. tracks aliased imports and namespace imports across react-i18next, next-intl, and react-intl", () => {
    const code = `
      import { useTranslation as useT, Trans as I18nTrans } from "react-i18next";
      import { useTranslations as useNextT } from "next-intl";
      import { getTranslations as getNextT, createTranslator as makeTr } from "next-intl/server";
      import {
        useIntl as useFmt,
        FormattedMessage as Msg,
        defineMessages as defMsgs,
      } from "react-intl";

      const msgs = defMsgs({
        greeting: { id: "intl.defined" },
      });

      export async function AliasedDemo() {
        const { t: tr } = useT("auth");
        const translate = tr;
        const [arrT] = useT("arr");
        const tNext = useNextT("Dashboard.Nav");
        const tSrv = await getNextT({ locale: "en", namespace: "Server" });
        const tManual = makeTr({ locale: "en", namespace: "Manual" });
        const intl = useFmt();
        const { formatMessage: fmt } = useFmt();

        return (
          <div>
            {translate("login")}
            {arrT("item")}
            {tNext("title")}
            {tSrv("meta")}
            {tManual("body")}
            {intl.formatMessage({ id: "intl.welcome" })}
            {fmt({ id: "intl.bye" })}
            <I18nTrans i18nKey="terms" ns="legal" />
            <Msg id="intl.jsx" />
          </div>
        );
      }
    `;

    const extracted = scanSource(code, "src/Aliased.tsx");
    expect(extracted.map((k) => k.key)).toEqual([
      "intl.defined",
      "auth.login",
      "arr.item",
      "Dashboard.Nav.title",
      "Server.meta",
      "Manual.body",
      "intl.welcome",
      "intl.bye",
      "legal.terms",
      "intl.jsx",
    ]);
  });

  it("7. combines defaultNamespace with keyPrefix when useTranslation(undefined, { keyPrefix }) is used", () => {
    const code = `
      import { useTranslation } from "react-i18next";
      export function Form() {
        const { t } = useTranslation(undefined, { keyPrefix: "form" });
        return <label>{t("email")}</label>;
      }
    `;

    const extracted = scanSource(code, "src/Form.tsx", {
      defaultNamespace: "translation",
    });
    expect(extracted.map((k) => k.key)).toEqual(["translation.form.email"]);
  });

  it("8. marks empty-head templates and partial-unresolved ternary/logical/array arguments as UNRESOLVED_KEY", () => {
    const code = `
      export function RiskyCalls({
        prefix,
        dyn,
        flag,
        arr,
      }: {
        prefix: string;
        dyn: string;
        flag: boolean;
        arr: string[];
      }) {
        return (
          <div>
            {t(\`\${prefix}.title\`)}
            {t(flag ? "known.yes" : dyn)}
            {t(dyn || "known.fallback")}
            {t(["known.arr", dyn])}
            {t([...arr, "known.spread"])}
          </div>
        );
      }
    `;

    const extracted = scanSource(code, "src/RiskyCalls.tsx");
    const staticKeys = extracted.filter((k) => !k.isUnresolved).map((k) => k.key);
    const unresolved = extracted.filter((k) => k.isUnresolved);

    expect(staticKeys).toEqual([
      "known.yes",
      "known.fallback",
      "known.arr",
      "known.spread",
    ]);
    expect(unresolved).toHaveLength(5);
    // Must NEVER emit "." as a bogus prefix
    expect(extracted.some((k) => k.key === ".")).toBe(false);

    const report = analyzeProject(extracted, {
      en: JSON.stringify({ dynamic: { title: "Protected" } }),
    });
    expect(report.summary.unresolvedCount).toBe(5);
  });

  it("9. surfaces TSX parse errors via scanSourceDetailed without crashing", () => {
    const broken = `
      export function Broken() {
        return <div>{t("ok.key")}<span></div>;
      }
    `;
    const detailed = scanSourceDetailed(broken, "src/Broken.tsx");
    expect(detailed.parseErrors.length).toBeGreaterThan(0);
    expect(detailed.keys.map((k) => k.key)).toContain("ok.key");
  });
});
