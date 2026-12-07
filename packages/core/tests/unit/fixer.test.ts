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

  it("handles single-line JSON, deleting first/middle/last/contiguous/alternating keys, and cascading empty nested containers", () => {
    const singleLine = '{"a":"1","b":"2","c":"3","d":"4","e":"5"}';
    expect(pruneUnusedKeys(singleLine, ["a", "c", "d", "e"])).toBe('{"b":"2"}');
    expect(pruneUnusedKeys(singleLine, ["a", "b", "c", "d", "e"])).toBe("{}");

    const cascaded = JSON.stringify(
      {
        keep: "ok",
        deep: {
          arr: [{ x: "dead1" }, { y: "dead2" }],
          nested: { z: "dead3" },
        },
        sibling: "stillHere",
      },
      null,
      2
    );
    const prunedCascade = pruneUnusedKeys(cascaded, [
      "deep.arr.0.x",
      "deep.arr.1.y",
      "deep.nested.z",
      "deep", // parent + child both passed simultaneously
      "nonexistent.path",
      "keep", // first key
      "keep", // duplicate input
    ]);
    expect(prunedCascade).toBe(
      ["{", '  "sibling": "stillHere"', "}"].join("\n")
    );
  });

  it("prunes 500 keys from a ~700 KB JSON file in well under 1 second while preserving all remaining entries", () => {
    const root: Record<string, Record<string, string>> = {};
    for (let ns = 0; ns < 250; ns++) {
      const group: Record<string, string> = {};
      for (let k = 0; k < 50; k++) {
        group[`key_${k}`] = `Value ${ns}_${k} for large fixture benchmark`;
      }
      root[`ns_${ns}`] = group;
    }
    const rawJson = `${JSON.stringify(root, null, 2)}\n`;
    expect(Buffer.byteLength(rawJson, "utf8")).toBeGreaterThan(680_000);

    const targets: string[] = [];
    for (let ns = 0; ns < 250; ns++) {
      for (let k = 0; k < 2 && targets.length < 500; k++) {
        targets.push(`ns_${ns}.key_${k}`);
      }
    }

    const start = performance.now();
    const output = pruneUnusedKeys(rawJson, targets);
    const elapsedMs = performance.now() - start;

    const parsed = JSON.parse(output) as Record<string, Record<string, string>>;
    expect(Object.keys(parsed)).toHaveLength(250);
    expect(parsed.ns_0?.key_0).toBeUndefined();
    expect(parsed.ns_0?.key_3).toBe("Value 0_3 for large fixture benchmark");
    expect(elapsedMs).toBeLessThan(1000);
  });

  it("reuses the initial parsed AST safely across repeated mutations without stale offsets and still rejects malformed JSON", () => {
    expect(() => pruneUnusedKeys('{ "a": "1", }', ["a"])).toThrow();

    const input = [
      "{",
      '  "a.b": "literal",',
      '  "a": {',
      '    "b": "nested",',
      '    "c": "keep"',
      "  },",
      '  "list": [',
      '    { "dead": "1", "live": "2" },',
      '    { "dead": "3" }',
      "  ]",
      "}",
      "",
    ].join("\n");

    const pass1 = pruneUnusedKeys(input, [["a.b"], ["list", 0, "dead"], ["list", 1, "dead"]]);
    expect(JSON.parse(pass1)).toEqual({
      a: { b: "nested", c: "keep" },
      list: [{ live: "2" }],
    });

    // Running a second prune on the mutated output must parse fresh offsets cleanly
    const pass2 = pruneUnusedKeys(pass1, ["a.b", ["list", 0, "live"]]);
    expect(pass2).toBe(["{", '  "a": {', '    "c": "keep"', "  }", "}", ""].join("\n"));
  });
});
