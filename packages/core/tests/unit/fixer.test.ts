import { describe, expect, it } from "vitest";
import { pruneUnusedKeys } from "../../src/engine/fixer.js";

describe("pruneUnusedKeys", () => {
  it("surgically removes unused keys and empty parent objects while preserving 4-space indentation", () => {
    const input = [
      "{",
      '    "common": {',
      '        "save": "Save",',
      '        "deadKey": "Remove me",',
      '        "cancel": "Cancel"',
      "    },",
      '    "orphanedSection": {',
      '        "deep": {',
      '            "unusedLeaf": "Gone"',
      "        }",
      "    },",
      '    "footer": {',
      '        "copyright": "2026"',
      "    }",
      "}",
      "",
    ].join("\n");

    const output = pruneUnusedKeys(input, [
      "common.deadKey",
      "orphanedSection.deep.unusedLeaf",
    ]);

    const expected = [
      "{",
      '    "common": {',
      '        "save": "Save",',
      '        "cancel": "Cancel"',
      "    },",
      '    "footer": {',
      '        "copyright": "2026"',
      "    }",
      "}",
      "",
    ].join("\n");

    expect(output).toBe(expected);
  });

  it("accurately prunes keys containing literal dots via exact jsonPath lookup or explicit jsonPath array", () => {
    const input = [
      "{",
      '  "auth.v2": {',
      '    "login.btn": "Log in",',
      '    "logout.btn": "Log out"',
      "  }",
      "}",
    ].join("\n");

    const afterFirst = pruneUnusedKeys(input, ["auth.v2.logout.btn"]);
    expect(afterFirst).toBe(
      [
        "{",
        '  "auth.v2": {',
        '    "login.btn": "Log in"',
        "  }",
        "}",
      ].join("\n")
    );

    const afterSecond = pruneUnusedKeys(afterFirst, [["auth.v2", "login.btn"]]);
    expect(afterSecond).toBe("{}");
  });

  it("preserves tab indentation and CRLF line endings when present", () => {
    const input = "{\r\n\t\"a\": \"Keep\",\r\n\t\"b\": \"Delete\"\r\n}\r\n";
    const output = pruneUnusedKeys(input, ["b"]);
    expect(output).toBe("{\r\n\t\"a\": \"Keep\"\r\n}\r\n");
  });

  it("prunes multiple nested array elements without index-shift corruption", () => {
    const input = JSON.stringify(
      {
        steps: ["keep0", "del1", "keep2", "del3"],
        faq: [
          { q: "dead0" },
          { q: "keep1", a: "deadA1" },
          { q: "dead2" },
        ],
      },
      null,
      2
    );

    const output = pruneUnusedKeys(input, [
      "steps.1",
      "steps.3",
      "faq.0.q",
      "faq.1.a",
      "faq.2.q",
    ]);

    expect(JSON.parse(output)).toEqual({
      steps: ["keep0", "keep2"],
      faq: [{ q: "keep1" }],
    });
  });

  it("refuses ambiguous string-only deletion on colliding keys but prunes exact jsonPath unambiguously", () => {
    const input = [
      "{",
      '  "auth.login": "Literal key",',
      '  "auth": {',
      '    "login": "Nested key",',
      '    "logout": "Sign out"',
      "  }",
      "}",
    ].join("\n");

    // Ambiguous string key must be skipped to prevent deleting the wrong entry
    const skipped = pruneUnusedKeys(input, ["auth.login"]);
    expect(skipped).toBe(input);

    // Exact jsonPath removes ONLY the targeted colliding path
    const prunedExact = pruneUnusedKeys(input, [["auth.login"]]);
    expect(JSON.parse(prunedExact)).toEqual({
      auth: {
        login: "Nested key",
        logout: "Sign out",
      },
    });
  });
});
