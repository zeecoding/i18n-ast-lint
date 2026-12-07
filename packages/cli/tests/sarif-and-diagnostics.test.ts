import { describe, expect, it } from "vitest";
import { analyzeProject, scanSource } from "@locale-lint/core";
import {
  formatGithubReport,
  formatJsonReport,
  formatSarifReport,
  formatTerminalReport,
} from "../src/reporter.js";

describe("Phase 6: Reporter Consistency & SARIF 2.1.0 Validation", () => {
  it("produces consistent diagnostics across terminal, JSON, GitHub, and SARIF 2.1.0 outputs with valid ruleIndex mapping", () => {
    const code = `
      export function Demo({ dyn }: { dyn: string }) {
        return (
          <div>
            {t("missing.key")}
            {t("greet", { nam: "Bob" })}
            {t(\`dyn.\${dyn}\`)}
          </div>
        );
      }
    `;

    const enJson = [
      "{",
      '  "greet": "Hello {{name}}",',
      '  "badIcu": "{count, plural, one {# item}}",',
      '  "col.a": "Literal",',
      '  "col": { "a": "Nested" }',
      "}",
    ].join("\n");
    const frJson = JSON.stringify({
      greet: "Bonjour {{nom}}",
    });

    const report = analyzeProject(scanSource(code, "src/Demo.tsx"), {
      en: enJson,
      fr: frJson,
    });

    const term = formatTerminalReport(report, { ci: true });
    const jsonParsed = JSON.parse(formatJsonReport(report)) as typeof report;
    const github = formatGithubReport(report);
    const sarif = JSON.parse(formatSarifReport(report)) as {
      $schema: string;
      version: string;
      runs: Array<{
        tool: {
          driver: {
            name: string;
            rules: Array<{
              id: string;
              defaultConfiguration?: { level: string };
            }>;
          };
        };
        results: Array<{
          ruleId: string;
          ruleIndex: number;
          level: string;
          message: { text: string };
          locations?: Array<{
            physicalLocation: {
              artifactLocation: { uri: string };
              region: { startLine: number; startColumn: number };
            };
          }>;
          properties?: { key?: string; suggestion?: string; confidence?: string };
        }>;
      }>;
    };

    expect(sarif.version).toBe("2.1.0");
    expect(sarif.$schema).toBe("https://json.schemastore.org/sarif-2.1.0.json");
    const run = sarif.runs[0]!;
    expect(run.results).toHaveLength(jsonParsed.diagnostics.length);

    for (let i = 0; i < run.results.length; i++) {
      const r = run.results[i]!;
      const d = jsonParsed.diagnostics[i]!;
      expect(r.ruleId).toBe(d.type);
      expect(run.tool.driver.rules[r.ruleIndex]?.id).toBe(d.type);
      expect(r.properties?.key).toBe(d.key);
      expect(r.properties?.suggestion).toBeTruthy();
      expect(r.properties?.confidence).toMatch(/^(high|medium|low)$/);
      if (r.locations?.[0]) {
        expect(r.locations[0].physicalLocation.artifactLocation.uri).not.toContain("\\");
        expect(r.locations[0].physicalLocation.region.startLine).toBeGreaterThanOrEqual(1);
        expect(r.locations[0].physicalLocation.region.startColumn).toBeGreaterThanOrEqual(1);
      }
    }

    const githubLines = github.split("\n").filter(Boolean);
    expect(githubLines).toHaveLength(jsonParsed.diagnostics.length);

    expect(term).toContain("KEY COLLISIONS");
    expect(term).toContain("INVALID ICU SYNTAX");
    expect(term).toContain("Fix:");
  });
});
