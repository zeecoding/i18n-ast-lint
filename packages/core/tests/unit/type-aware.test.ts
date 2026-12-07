import { describe, expect, it } from "vitest";
import { analyzeProject, scanSource } from "../../src/index.js";

describe("Phase 1 (Tier A): Local AST Type-Aware Union & Enum Resolution", () => {
  it("1. expands string literal union in template literal t(`status.${order.status}`) and catches unused + missing keys", () => {
    const code = `
      import { useTranslation } from "react-i18next";

      type OrderStatus = "pending" | "shipped" | "cancelled";
      interface Order {
        id: string;
        status: OrderStatus;
      }

      export function OrderBadge({ order }: { order: Order }) {
        const { t } = useTranslation();
        return <span>{t(\`status.\${order.status}\`)}</span>;
      }
    `;

    const extracted = scanSource(code, "src/OrderBadge.tsx");
    expect(extracted.map((k) => k.key)).toEqual([
      "status.pending",
      "status.shipped",
      "status.cancelled",
    ]);
    expect(extracted.every((k) => !k.isDynamicPrefix)).toBe(true);
    expect(extracted.every((k) => k.resolvedFromUnion === true)).toBe(true);

    const enJson = JSON.stringify(
      {
        status: {
          pending: "Pending",
          shipped: "Shipped",
          legacy_archived: "Archived",
        },
      },
      null,
      2
    );

    const report = analyzeProject(extracted, { en: enJson });
    const unused = report.diagnostics.filter((d) => d.type === "UNUSED_KEY");
    const missing = report.diagnostics.filter((d) => d.type === "MISSING_KEY");

    expect(unused.map((d) => d.key)).toEqual(["status.legacy_archived"]);
    expect(missing.map((d) => d.key)).toEqual(["status.cancelled"]);
  });

  it("2. handles templates with suffixes after interpolation and falls back cleanly when widened", () => {
    const typedCode = `
      type Tier = "free" | "pro";
      export function PlanLabel({ tier }: { tier: Tier }) {
        return <span>{t(\`plans.\${tier}.label\`)}</span>;
      }
    `;
    const typedExtracted = scanSource(typedCode, "src/PlanLabel.tsx");
    expect(typedExtracted.map((k) => k.key)).toEqual([
      "plans.free.label",
      "plans.pro.label",
    ]);

    const wideCode = `
      export function PlanLabelWide({ tier }: { tier: string }) {
        return <span>{t(\`plans.\${tier}.label\`)}</span>;
      }
    `;
    const wideExtracted = scanSource(wideCode, "src/PlanLabelWide.tsx");
    expect(wideExtracted).toHaveLength(1);
    expect(wideExtracted[0]).toMatchObject({
      key: "plans.",
      isDynamicPrefix: true,
    });
  });

  it("3. expands multi-hole Cartesian products within maxUnionExpansion", () => {
    const code = `
      type Tier = "free" | "pro";
      type Status = "open" | "closed";
      export function Matrix({ tier, status }: { tier: Tier; status: Status }) {
        return <span>{t(\`orders.\${tier}.\${status}\`)}</span>;
      }
    `;
    const extracted = scanSource(code, "src/Matrix.tsx");
    expect(extracted.map((k) => k.key)).toEqual([
      "orders.free.open",
      "orders.free.closed",
      "orders.pro.open",
      "orders.pro.closed",
    ]);
  });

  it("4. safely falls back to dynamic prefix protection when Cartesian expansion exceeds maxUnionExpansion", () => {
    const code = `
      type TenA = "a1" | "a2" | "a3" | "a4" | "a5" | "a6" | "a7" | "a8" | "a9" | "a10";
      type TenB = "b1" | "b2" | "b3" | "b4" | "b5" | "b6" | "b7" | "b8" | "b9" | "b10";
      export function Huge({ a, b }: { a: TenA; b: TenB }) {
        return <span>{t(\`orders.\${a}.\${b}\`)}</span>;
      }
    `;
    const extracted = scanSource(code, "src/Huge.tsx", { maxUnionExpansion: 64 });
    expect(extracted).toHaveLength(1);
    expect(extracted[0]).toMatchObject({
      key: "orders.",
      isDynamicPrefix: true,
    });

    const report = analyzeProject(extracted, {
      en: JSON.stringify({ orders: { a1: { b1: "One" } } }),
    });
    expect(report.diagnostics.filter((d) => d.type === "UNUSED_KEY")).toHaveLength(0);
    expect(report.diagnostics.filter((d) => d.type === "DYNAMIC_KEY_DETECTED")).toHaveLength(1);
  });

  it("5. falls back to prefix protection on wide types (string, any, unknown, template string, untyped)", () => {
    const code = `
      type DynamicCode = \`err_\${string}\`;
      export function WideCases(
        { s, a, u, dc, untyped }: { s: string; a: any; u: unknown; dc: DynamicCode; untyped }
      ) {
        return (
          <div>
            {t(\`a.\${s}\`)}
            {t(\`b.\${a}\`)}
            {t(\`c.\${u}\`)}
            {t(\`d.\${dc}\`)}
            {t(\`e.\${untyped}\`)}
          </div>
        );
      }
    `;
    const extracted = scanSource(code, "src/WideCases.tsx");
    expect(extracted.map((k) => ({ key: k.key, isDynamicPrefix: k.isDynamicPrefix }))).toEqual([
      { key: "a.", isDynamicPrefix: true },
      { key: "b.", isDynamicPrefix: true },
      { key: "c.", isDynamicPrefix: true },
      { key: "d.", isDynamicPrefix: true },
      { key: "e.", isDynamicPrefix: true },
    ]);
  });

  it("6. strips null and undefined from finite unions, while widening string | undefined", () => {
    const code = `
      type OrderStatus = "pending" | "shipped";
      interface Props {
        status?: OrderStatus | null;
        raw?: string | undefined;
      }
      export function NullableStatus({ status, raw }: Props) {
        return (
          <div>
            {t(\`status.\${status}\`)}
            {t(\`raw.\${raw}\`)}
          </div>
        );
      }
    `;
    const extracted = scanSource(code, "src/NullableStatus.tsx");
    expect(extracted.map((k) => ({ key: k.key, isDynamicPrefix: k.isDynamicPrefix }))).toEqual([
      { key: "status.pending", isDynamicPrefix: false },
      { key: "status.shipped", isDynamicPrefix: false },
      { key: "raw.", isDynamicPrefix: true },
    ]);
  });

  it("7. resolves string, const, and numeric TypeScript enums", () => {
    const code = `
      enum Role {
        Admin = "admin",
        User = "user",
      }
      const enum Step {
        First = 0,
        Second = 1,
        Third,
      }
      export function EnumDemo({ role, step }: { role: Role; step: Step }) {
        return (
          <div>
            {t(\`roles.\${role}\`)}
            {t(\`steps.\${step}\`)}
          </div>
        );
      }
    `;
    const extracted = scanSource(code, "src/EnumDemo.tsx");
    expect(extracted.map((k) => k.key)).toEqual([
      "roles.admin",
      "roles.user",
      "steps.0",
      "steps.1",
      "steps.2",
    ]);
  });

  it("8. resolves as const arrays ((typeof X)[number]) and keyof typeof object maps", () => {
    const code = `
      const STATUSES = ["pending", "shipped"] as const;
      type Status = (typeof STATUSES)[number];

      const PRIORITY_MAP = {
        low: 1,
        high: 2,
      } as const;
      type Priority = keyof typeof PRIORITY_MAP;

      export function ConstTypes({ status, priority }: { status: Status; priority: Priority }) {
        return (
          <div>
            {t(\`status.\${status}\`)}
            {t(\`priority.\${priority}\`)}
          </div>
        );
      }
    `;
    const extracted = scanSource(code, "src/ConstTypes.tsx");
    expect(extracted.map((k) => k.key)).toEqual([
      "status.pending",
      "status.shipped",
      "priority.low",
      "priority.high",
    ]);
  });

  it("9. resolves direct union identifiers t(labelKey) without emitting UNRESOLVED_KEY", () => {
    const code = `
      export function ActionBtn({ labelKey }: { labelKey: "btn.save" | "btn.cancel" }) {
        return <button>{t(labelKey)}</button>;
      }
    `;
    const extracted = scanSource(code, "src/ActionBtn.tsx");
    expect(extracted.map((k) => k.key)).toEqual(["btn.save", "btn.cancel"]);
    expect(extracted.some((k) => k.isUnresolved)).toBe(false);
  });

  it("10. combines scoped useTranslation(ns, { keyPrefix }) with union expansion and nested property chains", () => {
    const code = `
      import { useTranslation } from "react-i18next";

      interface Payment {
        status: "paid" | "failed";
      }
      interface Order {
        payment: Payment;
      }

      export function OrderPayment({ order }: { order: Order }) {
        const { t } = useTranslation("orders", { keyPrefix: "badge" });
        return <span>{t(\`payment.\${order.payment.status}\`)}</span>;
      }
    `;
    const extracted = scanSource(code, "src/OrderPayment.tsx");
    expect(extracted.map((k) => k.key)).toEqual([
      "orders.badge.payment.paid",
      "orders.badge.payment.failed",
    ]);
  });

  it("11. surfaces a --type-aware hint on imported/external types that cannot be resolved locally", () => {
    const code = `
      import type { Order } from "./types";
      export function ImportedBadge({ order }: { order: Order }) {
        return <span>{t(\`status.\${order.status}\`)}</span>;
      }
    `;
    const extracted = scanSource(code, "src/ImportedBadge.tsx");
    expect(extracted).toHaveLength(1);
    expect(extracted[0]?.isDynamicPrefix).toBe(true);
    expect(extracted[0]?.key).toBe("status.");

    const report = analyzeProject(extracted, {
      en: JSON.stringify({ status: { pending: "Pending" } }),
    });
    const dyn = report.diagnostics.find((d) => d.type === "DYNAMIC_KEY_DETECTED");
    expect(dyn?.message).toContain("--type-aware");
  });

  it("12. NEVER fabricates fake keys for non-literal object properties in const objects", () => {
    const code = `
      function getDynamicCode(): string { return "runtime"; }
      const CONFIG = {
        errorCode: getDynamicCode(),
        staticCode: "static_err",
      } as const;
      type ConfigKeys = keyof typeof CONFIG;

      export function ConfigErrors({ cfgKey }: { cfgKey: ConfigKeys }) {
        return (
          <div>
            {t(\`errors.\${CONFIG.errorCode}\`)}
            {t(\`errors.\${CONFIG.staticCode}\`)}
            {t(\`cfg.\${cfgKey}\`)}
          </div>
        );
      }
    `;

    const extracted = scanSource(code, "src/ConfigErrors.tsx");
    expect(extracted.map((k) => ({ key: k.key, isDynamicPrefix: k.isDynamicPrefix }))).toEqual([
      { key: "errors.", isDynamicPrefix: true },
      { key: "errors.static_err", isDynamicPrefix: false },
      { key: "cfg.errorCode", isDynamicPrefix: false },
      { key: "cfg.staticCode", isDynamicPrefix: false },
    ]);
    // Must NEVER fabricate "errors.errorCode"
    expect(extracted.some((k) => k.key === "errors.errorCode")).toBe(false);
  });

  it("13. resolves nested const objects, element access, destructuring, for..of over const arrays, multi-level inheritance, utility types, and local generic constraints", () => {
    const code = `
      const KEYS = {
        AUTH: { LOGIN: "auth.login" },
      } as const;
      const STATUS_MAP = {
        open: "status.open",
        closed: "status.closed",
      } as const;
      const LIST = ["item.a", "item.b"] as const;

      interface BaseA { a: "va1" | "va2"; }
      interface BaseB extends BaseA { b: "vb"; }
      interface Leaf extends BaseB { c: string; }

      type Refined = Exclude<"r1" | "r2" | "r3", "r2">;

      export function Advanced<T extends "g1" | "g2">({
        leaf,
        status,
        gen,
        ref,
      }: {
        leaf: Readonly<Leaf>;
        status: "open" | "closed";
        gen: T;
        ref: NonNullable<Refined | null>;
      }) {
        const { a } = leaf;
        const items: string[] = [];
        for (const entry of LIST) {
          items.push(t(entry));
        }
        return (
          <div>
            {t(KEYS.AUTH.LOGIN)}
            {t(STATUS_MAP[status])}
            {t(\`a.\${a}\`)}
            {t(\`g.\${gen}\`)}
            {t(\`r.\${ref}\`)}
          </div>
        );
      }
    `;

    const extracted = scanSource(code, "src/Advanced.tsx");
    expect(extracted.map((k) => k.key)).toEqual([
      "item.a",
      "item.b",
      "auth.login",
      "status.open",
      "status.closed",
      "a.va1",
      "a.va2",
      "g.g1",
      "g.g2",
      "r.r1",
      "r.r3",
    ]);
  });

  it("14. handles recursive type aliases without hanging or infinite recursion", () => {
    const code = `
      type Tree = "leaf" | { child: Tree };
      export function Rec({ node }: { node: Tree }) {
        return <span>{t(\`tree.\${node}\`)}</span>;
      }
    `;
    const extracted = scanSource(code, "src/Rec.tsx");
    expect(extracted).toHaveLength(1);
    expect(extracted[0]).toMatchObject({
      key: "tree.",
      isDynamicPrefix: true,
    });
  });
});
