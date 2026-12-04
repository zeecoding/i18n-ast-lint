import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const cliBinPath = resolve(__dirname, "../dist/bin.mjs");

interface CliExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function execCli(args: string[], cwd: string): Promise<CliExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [cliBinPath, ...args],
      { cwd }
    );
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
}

describe("Phase 4: CLI sync Command & CI Reporters (--format github | sarif)", () => {
  const tempDirs: string[] = [];

  async function createTempFixture(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), `locale-lint-p4-${prefix}-`));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  });

  it("syncs missing keys in flat locales, supports --dry-run, --placeholder, and --copy-base", async () => {
    const repoDir = await createTempFixture("sync-flat");
    await mkdir(join(repoDir, "src"), { recursive: true });
    await mkdir(join(repoDir, "locales"), { recursive: true });

    await writeFile(
      join(repoDir, "src", "App.tsx"),
      `
      export function App() {
        return <div>{t("home.title")} {t("home.subtitle")}</div>;
      }
      `
    );

    await writeFile(
      join(repoDir, "locales", "en.json"),
      JSON.stringify(
        {
          home: {
            title: "Welcome",
            subtitle: "Fast AST linting",
          },
        },
        null,
        2
      ) + "\n"
    );

    const initialFr = [
      "{",
      '  "home": {',
      '    "title": "Bienvenue"',
      "  }",
      "}",
      "",
    ].join("\n");
    await writeFile(join(repoDir, "locales", "fr.json"), initialFr);

    // 1. --dry-run must NOT modify fr.json
    const dryRun = await execCli(["sync", "--dry-run", "--json"], repoDir);
    expect(dryRun.exitCode).toBe(0);
    const dryParsed = JSON.parse(dryRun.stdout) as {
      dryRun: boolean;
      totalAddedKeys: number;
      modifiedFiles: Array<{ filePath: string; addedKeys: string[] }>;
    };
    expect(dryParsed.dryRun).toBe(true);
    expect(dryParsed.totalAddedKeys).toBe(1);
    expect(dryParsed.modifiedFiles[0]?.addedKeys).toEqual(["home.subtitle"]);
    expect(await readFile(join(repoDir, "locales", "fr.json"), "utf8")).toBe(initialFr);

    // 2. Real sync with --placeholder "[TODO] {{value}}"
    const syncRes = await execCli(
      ["sync", "--placeholder", "[TODO] {{value}}", "--json"],
      repoDir
    );
    expect(syncRes.exitCode).toBe(0);

    const updatedFr = JSON.parse(
      await readFile(join(repoDir, "locales", "fr.json"), "utf8")
    );
    expect(updatedFr).toEqual({
      home: {
        title: "Bienvenue",
        subtitle: "[TODO] Fast AST linting",
      },
    });

    // 3. Subsequent check --ci exits 0
    const checkAfter = await execCli(["check", "--ci"], repoDir);
    expect(checkAfter.exitCode).toBe(0);
  }, 20_000);

  it("syncs namespaced locales and creates missing namespace JSON files in target locales", async () => {
    const repoDir = await createTempFixture("sync-ns");
    await mkdir(join(repoDir, "src"), { recursive: true });
    await mkdir(join(repoDir, "public", "locales", "en"), { recursive: true });
    await mkdir(join(repoDir, "public", "locales", "fr"), { recursive: true });

    await writeFile(
      join(repoDir, "src", "App.tsx"),
      `
      import { useTranslation } from "react-i18next";
      export function App() {
        const { t: tAuth } = useTranslation("auth");
        const { t: tBill } = useTranslation("billing");
        return <div>{tAuth("login")} {tAuth("logout")} {tBill("pay")}</div>;
      }
      `
    );

    await writeFile(
      join(repoDir, "public", "locales", "en", "auth.json"),
      JSON.stringify({ login: "Sign in", logout: "Sign out" }, null, 2) + "\n"
    );
    await writeFile(
      join(repoDir, "public", "locales", "en", "billing.json"),
      JSON.stringify({ pay: "Pay now" }, null, 2) + "\n"
    );
    await writeFile(
      join(repoDir, "public", "locales", "fr", "auth.json"),
      JSON.stringify({ login: "Connexion" }, null, 2) + "\n"
    );

    const syncRes = await execCli(["sync", "--copy-base"], repoDir);
    expect(syncRes.exitCode).toBe(0);

    const frAuth = JSON.parse(
      await readFile(join(repoDir, "public", "locales", "fr", "auth.json"), "utf8")
    );
    expect(frAuth).toEqual({ login: "Connexion", logout: "Sign out" });

    const frBillingPath = join(repoDir, "public", "locales", "fr", "billing.json");
    expect(existsSync(frBillingPath)).toBe(true);
    expect(JSON.parse(await readFile(frBillingPath, "utf8"))).toEqual({
      pay: "Pay now",
    });

    const checkAfter = await execCli(["check", "--ci"], repoDir);
    expect(checkAfter.exitCode).toBe(0);
  }, 20_000);

  it("outputs valid GitHub Actions workflow commands (--format github) and SARIF 2.1.0 (--format sarif)", async () => {
    const repoDir = await createTempFixture("ci-formats");
    await mkdir(join(repoDir, "src"), { recursive: true });
    await mkdir(join(repoDir, "locales"), { recursive: true });

    await writeFile(
      join(repoDir, "src", "App.tsx"),
      `
      export function App({ code }: { code: string }) {
        return <div>{t("hello", { nam: "Bob" })} {t(\`errors.\${code}\`)}</div>;
      }
      `
    );

    await writeFile(
      join(repoDir, "locales", "en.json"),
      JSON.stringify(
        {
          hello: "Hello {{name}}",
          errors: { timeout: "Timed out" },
          dead: "Unused",
        },
        null,
        2
      )
    );
    await writeFile(
      join(repoDir, "locales", "fr.json"),
      JSON.stringify(
        {
          hello: "Bonjour {{nom}}",
        },
        null,
        2
      )
    );

    // 1. --format github
    const ghRes = await execCli(["check", "--format", "github"], repoDir);
    expect(ghRes.exitCode).toBe(1);
    expect(ghRes.stdout).not.toContain("\x1b[");
    expect(ghRes.stdout).toContain("::error ");
    expect(ghRes.stdout).toContain("title=INTERPOLATION_MISMATCH::");
    expect(ghRes.stdout).toContain("title=UNUSED_KEY::");
    expect(ghRes.stdout).toContain("::warning ");
    expect(ghRes.stdout).toContain("title=CALLSITE_INTERPOLATION_MISMATCH::");
    expect(ghRes.stdout).toContain("::notice ");
    expect(ghRes.stdout).toContain("title=DYNAMIC_KEY_DETECTED::");

    // 2. --format sarif
    const sarifRes = await execCli(["check", "--format", "sarif"], repoDir);
    expect(sarifRes.exitCode).toBe(1);
    const sarif = JSON.parse(sarifRes.stdout) as {
      version: string;
      $schema: string;
      runs: Array<{
        tool: { driver: { name: string; version: string; rules: Array<{ id: string }> } };
        results: Array<{
          ruleId: string;
          level: string;
          message: { text: string };
          locations?: Array<{
            physicalLocation: {
              artifactLocation: { uri: string };
              region: { startLine: number; startColumn: number };
            };
          }>;
        }>;
      }>;
    };
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.$schema).toContain("sarif-2.1.0");
    const run = sarif.runs[0]!;
    expect(run.tool.driver.name).toBe("i18n-ast-lint");
    expect(run.tool.driver.version).toBe("0.1.2");
    expect(run.tool.driver.rules.length).toBeGreaterThanOrEqual(8);
    expect(run.results.some((r) => r.ruleId === "INTERPOLATION_MISMATCH" && r.level === "error")).toBe(true);
    expect(run.results.some((r) => r.ruleId === "CALLSITE_INTERPOLATION_MISMATCH" && r.level === "warning")).toBe(true);
    expect(run.results[0]?.locations?.[0]?.physicalLocation.region.startLine).toBeGreaterThan(0);

    // 3. Invalid format exits 2
    const invalidRes = await execCli(["check", "--format", "xml"], repoDir);
    expect(invalidRes.exitCode).toBe(2);
  }, 20_000);
});
