import { describe, expect, it } from "vitest";
import {
  analyzeInterpolation,
  analyzeProject,
  flattenLocale,
  pruneUnusedKeys,
  scanSource,
} from "../../src/index.js";

/**
 * Deterministic 32-bit PRNG (Mulberry32) for reproducible property-based & fuzz tests.
 */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomIdent(rng: () => number, len = 5): string {
  const chars = "abcdefghijklmnopqrstuvwxyz";
  let out = "";
  for (let i = 0; i < len; i++) {
    out += chars[Math.floor(rng() * chars.length)];
  }
  return out;
}

describe("Property-Based & Bounded Fuzz Testing", () => {
  it("Invariant 1: flattening never silently loses distinct JSON paths (including collisions)", () => {
    const rng = createSeededRng(42);
    for (let trial = 0; trial < 30; trial++) {
      const k1 = randomIdent(rng);
      const k2 = randomIdent(rng);
      const colliding = `${k1}.${k2}`;

      const obj: Record<string, unknown> = {
        [colliding]: `lit_${trial}`,
        [k1]: {
          [k2]: `nest_${trial}`,
          extra: `extra_${trial}`,
        },
      };
      const raw = JSON.stringify(obj, null, 2);
      const flat = flattenLocale(raw);

      expect(flat.allEntries).toHaveLength(3);
      expect(flat.collisions?.length).toBe(1);
      expect(flat.allEntries?.map((e) => e.value).sort()).toEqual(
        [`extra_${trial}`, `lit_${trial}`, `nest_${trial}`].sort()
      );
    }
  });

  it("Invariant 2 & 3: pruning never alters retained translation values or formatting outside edited ranges", () => {
    const rng = createSeededRng(1337);
    for (let trial = 0; trial < 25; trial++) {
      const indent = trial % 2 === 0 ? "  " : "\t";
      const eol = trial % 3 === 0 ? "\r\n" : "\n";
      const keepCount = 3 + Math.floor(rng() * 4);
      const dropCount = 1 + Math.floor(rng() * 3);

      const keepMap = new Map<string, string>();
      const dropKeys: string[] = [];
      const obj: Record<string, Record<string, string>> = {
        section: {},
      };

      for (let i = 0; i < keepCount; i++) {
        const k = `keep_${i}_${randomIdent(rng, 3)}`;
        const v = `Value ${trial}-${i} {{var_${i}}}`;
        obj.section![k] = v;
        keepMap.set(`section.${k}`, v);
      }
      for (let i = 0; i < dropCount; i++) {
        const k = `drop_${i}_${randomIdent(rng, 3)}`;
        obj.section![k] = `Dead ${i}`;
        dropKeys.push(`section.${k}`);
      }

      const raw = JSON.stringify(obj, null, indent).replace(/\n/g, eol) + eol;
      const pruned = pruneUnusedKeys(raw, dropKeys);

      expect(pruned.includes("\r\n")).toBe(eol === "\r\n");
      const parsed = flattenLocale(pruned);
      for (const [k, v] of keepMap.entries()) {
        expect(parsed.values[k]).toBe(v);
      }
      for (const dk of dropKeys) {
        expect(parsed.values[dk]).toBeUndefined();
      }
    }
  });

  it("Invariant 4: repeated analysis of unchanged input is 100% deterministic", () => {
    const code = `
      import { useTranslation } from "react-i18next";
      type Code = "a" | "b";
      export function Det({ c, dyn }: { c: Code; dyn: string }) {
        const { t } = useTranslation("ns");
        return <div>{t(\`k.\${c}\`)} {t(\`p.\${dyn}\`)} {t("x", { name: "A" })}</div>;
      }
    `;
    const locales = {
      en: JSON.stringify({ ns: { k: { a: "A", b: "B" }, x: "Hi {{name}}", dead: "D" } }),
      fr: JSON.stringify({ ns: { k: { a: "A" }, x: "Salut {{nom}}" } }),
    };

    const first = analyzeProject(scanSource(code, "src/Det.tsx"), locales, undefined, {
      durationMs: 1,
    });
    for (let i = 0; i < 5; i++) {
      const next = analyzeProject(scanSource(code, "src/Det.tsx"), locales, undefined, {
        durationMs: 1,
      });
      expect(next).toEqual(first);
    }
  });

  it("Invariant 5 & Bounded Fuzz: malformed JSON never succeeds as valid, and fuzzed inputs never throw unhandled crashes", () => {
    const rng = createSeededRng(9001);
    const badJsonSamples = [
      "",
      "{",
      "{]",
      '{"a": 1,}',
      '{"a": undefined}',
      "[1, 2, 3]",
      "null",
      "42",
      '{"a": "unterminated}',
    ];
    for (const sample of badJsonSamples) {
      expect(() => flattenLocale(sample)).toThrow();
    }

    const alphabet = "abc{}[]()\"'`:.,;<>\\/ \n\t$t01";
    for (let i = 0; i < 100; i++) {
      const len = 10 + Math.floor(rng() * 80);
      let fuzz = "";
      for (let j = 0; j < len; j++) {
        fuzz += alphabet[Math.floor(rng() * alphabet.length)];
      }
      // Scanner and interpolation analyzer must never crash on arbitrary fuzzed strings
      expect(() => scanSource(fuzz, `src/fuzz_${i}.tsx`)).not.toThrow();
      expect(() => analyzeInterpolation(fuzz)).not.toThrow();
    }
  });
});
