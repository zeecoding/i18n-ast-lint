import { describe, expect, it } from "vitest";
import { syncMissingKeys } from "../../src/index.js";

describe("Phase 4: Format-Preserving syncMissingKeys()", () => {
  it("1. inserts flat and deeply nested missing keys while preserving 4-space indentation, CRLF, and sibling order", () => {
    const targetRaw = [
      "{",
      '    "common": {',
      '        "save": "Enregistrer"',
      "    }",
      "}",
      "",
    ].join("\r\n");

    const updated = syncMissingKeys(targetRaw, [
      {
        key: "common.cancel",
        jsonPath: ["common", "cancel"],
        baseValue: "Cancel",
      },
      {
        key: "billing.invoice.title",
        jsonPath: ["billing", "invoice", "title"],
        baseValue: "Invoice",
      },
    ]);

    expect(updated).toContain("\r\n");
    expect(updated).toContain('        "save": "Enregistrer",');
    expect(updated).toContain('        "cancel": ""');
    expect(JSON.parse(updated)).toEqual({
      common: {
        save: "Enregistrer",
        cancel: "",
      },
      billing: {
        invoice: {
          title: "",
        },
      },
    });

    // Idempotent on re-run
    const secondRun = syncMissingKeys(updated, [
      {
        key: "common.cancel",
        jsonPath: ["common", "cancel"],
        baseValue: "Cancel",
      },
      {
        key: "billing.invoice.title",
        jsonPath: ["billing", "invoice", "title"],
        baseValue: "Invoice",
      },
    ]);
    expect(secondRun).toBe(updated);
  });

  it("2. preserves literal-dot keys via jsonPath tuples and never overwrites existing values", () => {
    const targetRaw = JSON.stringify(
      {
        "auth.v2": {
          "existing.btn": "",
        },
      },
      null,
      "\t"
    );

    const updated = syncMissingKeys(
      targetRaw,
      [
        {
          key: "auth.v2.existing.btn",
          jsonPath: ["auth.v2", "existing.btn"],
          baseValue: "Sign in",
        },
        {
          key: "auth.v2.login.button",
          jsonPath: ["auth.v2", "login.button"],
          baseValue: "Log in",
        },
      ],
      { copyBase: true }
    );

    expect(updated).toContain('\t\t"login.button": "Log in"');
    expect(JSON.parse(updated)).toEqual({
      "auth.v2": {
        "existing.btn": "",
        "login.button": "Log in",
      },
    });
  });

  it("3. supports custom placeholder template '[TODO] {{value}}' and empty '{}' target", () => {
    const updated = syncMissingKeys(
      "{}\n",
      [
        {
          key: "hero.title",
          jsonPath: ["hero", "title"],
          baseValue: "Welcome aboard",
        },
      ],
      { placeholder: "[TODO] {{value}}" }
    );

    expect(JSON.parse(updated)).toEqual({
      hero: {
        title: "[TODO] Welcome aboard",
      },
    });
  });
});
