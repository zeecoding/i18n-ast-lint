import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { LintReport } from "@locale-lint/core";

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
    const e = err as {
      stdout?: string;
      stderr?: string;
      code?: number;
    };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
}

describe("CLI End-to-End Suite (Issues #35 & #43, Namespaced Pruning, Exit Codes)", () => {
  const tempDirs: string[] = [];

  async function createTempFixture(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), `locale-lint-${prefix}-`));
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

  it("8. Issues #35 & #43 (ESM + CI Exit Codes): runs inside a \"type\": \"module\" repo, exits 1 on unused keys, prunes cleanly with fix, and exits 0 afterwards", async () => {
    const repoDir = await createTempFixture("esm-ci");
    await mkdir(join(repoDir, "src"), { recursive: true });
    await mkdir(join(repoDir, "locales"), { recursive: true });

    await writeFile(
      join(repoDir, "package.json"),
      JSON.stringify({ name: "esm-fixture", type: "module", private: true }, null, 2)
    );

    await writeFile(
      join(repoDir, "i18n-ast-lint.config.mjs"),
      `export default {
        baseLocale: "en",
        localesDir: "locales",
        srcDir: ["src"]
      };\n`
    );

    await writeFile(
      join(repoDir, "src", "App.tsx"),
      `
      import { useTranslation } from "react-i18next";
      export function App() {
        const { t } = useTranslation("auth");
        return <button>{t("login")}</button>;
      }
      `
    );

    await writeFile(
      join(repoDir, "locales", "en.json"),
      [
        "{",
        '  "auth": {',
        '    "login": "Sign in",',
        '    "unused_legacy": "Delete me"',
        "  }",
        "}",
        "",
      ].join("\n")
    );

    // 1. `check --ci` must exit 1 and contain no ANSI escape sequences
    const initialCheck = await execCli(["check", "--ci"], repoDir);
    expect(initialCheck.exitCode).toBe(1);
    expect(initialCheck.stdout).not.toContain("\x1b[");
    expect(initialCheck.stdout).toContain("i18n-ast-lint v0.1.2");
    expect(initialCheck.stdout).toContain("auth.unused_legacy");

    // 2. `check --json` outputs valid JSON report and still exits 1 on error diagnostics
    const jsonCheck = await execCli(["check", "--json"], repoDir);
    expect(jsonCheck.exitCode).toBe(1);
    const parsedReport = JSON.parse(jsonCheck.stdout) as LintReport;
    expect(parsedReport.summary.unusedCount).toBe(1);
    expect(parsedReport.diagnostics[0]?.key).toBe("auth.unused_legacy");

    // 3. `fix` removes auth.unused_legacy while preserving formatting
    const fixRun = await execCli(["fix"], repoDir);
    expect(fixRun.exitCode).toBe(0);

    const updatedEn = await readFile(join(repoDir, "locales", "en.json"), "utf8");
    expect(updatedEn).toBe(
      [
        "{",
        '  "auth": {',
        '    "login": "Sign in"',
        "  }",
        "}",
        "",
      ].join("\n")
    );

    // 4. Subsequent `check --ci` exits 0
    const finalCheck = await execCli(["check", "--ci"], repoDir);
    expect(finalCheck.exitCode).toBe(0);
    expect(finalCheck.stdout).toContain("All translation keys and interpolations are in sync");
  }, 20_000);

  it("tracks { locale, namespace, filePath } and strips namespace prefixes when running fix on public/locales/<locale>/<ns>.json", async () => {
    const repoDir = await createTempFixture("namespaced-locales");
    await mkdir(join(repoDir, "src"), { recursive: true });
    await mkdir(join(repoDir, "public", "locales", "en"), { recursive: true });

    await writeFile(
      join(repoDir, "src", "Login.tsx"),
      `
      import { useTranslation } from "react-i18next";
      export function Login() {
        const { t } = useTranslation("auth");
        const { t: tCommon } = useTranslation("common");
        return <div>{t("title")} {tCommon("save")}</div>;
      }
      `
    );

    await writeFile(
      join(repoDir, "public", "locales", "en", "auth.json"),
      [
        "{",
        '    "title": "Welcome back",',
        '    "dead_auth_key": "Remove from auth.json"',
        "}",
      ].join("\n")
    );

    await writeFile(
      join(repoDir, "public", "locales", "en", "common.json"),
      [
        "{",
        '    "save": "Save changes",',
        '    "dead_common_key": "Remove from common.json"',
        "}",
      ].join("\n")
    );

    // Zero-config detects public/locales and src automatically
    const checkBefore = await execCli(["check", "--json"], repoDir);
    expect(checkBefore.exitCode).toBe(1);
    const reportBefore = JSON.parse(checkBefore.stdout) as LintReport;
    expect(reportBefore.diagnostics.map((d) => d.key).sort()).toEqual([
      "auth.dead_auth_key",
      "common.dead_common_key",
    ]);

    const fixRes = await execCli(["fix", "--json"], repoDir);
    expect(fixRes.exitCode).toBe(0);

    const authContent = await readFile(
      join(repoDir, "public", "locales", "en", "auth.json"),
      "utf8"
    );
    const commonContent = await readFile(
      join(repoDir, "public", "locales", "en", "common.json"),
      "utf8"
    );

    expect(authContent).toBe(['{', '    "title": "Welcome back"', '}'].join("\n"));
    expect(commonContent).toBe(['{', '    "save": "Save changes"', '}'].join("\n"));

    const checkAfter = await execCli(["check"], repoDir);
    expect(checkAfter.exitCode).toBe(0);
  }, 20_000);

  it("exits with code 2 on malformed JSON or missing config file", async () => {
    const repoDir = await createTempFixture("fatal-exit-2");
    await mkdir(join(repoDir, "src"), { recursive: true });
    await mkdir(join(repoDir, "locales"), { recursive: true });

    await writeFile(join(repoDir, "src", "index.ts"), `export const x = 1;\n`);
    await writeFile(
      join(repoDir, "locales", "en.json"),
      `{ "broken": "trailing comma", }`
    );

    const malformedRes = await execCli(["check"], repoDir);
    expect(malformedRes.exitCode).toBe(2);
    expect(malformedRes.stderr).toContain("Invalid JSON syntax");

    const badConfigRes = await execCli(
      ["check", "--config", "nonexistent.config.json"],
      repoDir
    );
    expect(badConfigRes.exitCode).toBe(2);
    expect(badConfigRes.stderr).toContain("Config file not found");
  }, 20_000);

  it("refuses to prune in fix mode when an unscoped unresolved t(dynamicVar) call exists unless --force is passed", async () => {
    const repoDir = await createTempFixture("unresolved-safety");
    await mkdir(join(repoDir, "src"), { recursive: true });
    await mkdir(join(repoDir, "locales"), { recursive: true });

    await writeFile(
      join(repoDir, "src", "Dynamic.tsx"),
      `
      export function Dynamic({ someExternalKey }: { someExternalKey: string }) {
        return <div>{t(someExternalKey)}</div>;
      }
      `
    );

    const initialEn = JSON.stringify(
      {
        menu: {
          home: "Home",
        },
      },
      null,
      2
    );
    await writeFile(join(repoDir, "locales", "en.json"), initialEn);

    // 1. Running `fix` without `--force` aborts with exit code 1 and leaves en.json untouched
    const blockedFix = await execCli(["fix"], repoDir);
    expect(blockedFix.exitCode).toBe(1);
    expect(blockedFix.stderr).toContain("Aborted fix");
    expect(blockedFix.stderr).toContain("t(someExternalKey)");

    const enAfterBlocked = await readFile(join(repoDir, "locales", "en.json"), "utf8");
    expect(enAfterBlocked).toBe(initialEn);

    // 2. Running `fix --force` overrides the guard and prunes
    const forcedFix = await execCli(["fix", "--force"], repoDir);
    expect(forcedFix.exitCode).toBe(0);
    const enAfterForced = await readFile(join(repoDir, "locales", "en.json"), "utf8");
    expect(enAfterForced).toBe("{}");
  }, 20_000);

  it("preserves namespaced DUPLICATE_KEY exact filePath/line/column, supports --dry-run, --backup, --max-deletions, partial-scan block, and unknown command exit 2", async () => {
    const repoDir = await createTempFixture("safety-and-ns-dup");
    await mkdir(join(repoDir, "src"), { recursive: true });
    await mkdir(join(repoDir, "public", "locales", "en"), { recursive: true });

    await writeFile(
      join(repoDir, "src", "App.tsx"),
      `
      import { useTranslation } from "react-i18next";
      export function App() {
        const { t } = useTranslation("auth");
        return <div>{t("login")}</div>;
      }
      `
    );

    const authJson = [
      "{",
      '  "login": "Sign in",',
      '  "login": "Duplicate sign in",',
      '  "dead_a": "Dead A",',
      '  "dead_b": "Dead B"',
      "}",
      "",
    ].join("\n");
    await writeFile(join(repoDir, "public", "locales", "en", "auth.json"), authJson);

    // 1. Namespaced DUPLICATE_KEY reports exact file and line 3
    const checkRes = await execCli(["check", "--json"], repoDir);
    expect(checkRes.exitCode).toBe(1);
    const report = JSON.parse(checkRes.stdout) as LintReport;
    const dup = report.diagnostics.find((d) => d.type === "DUPLICATE_KEY");
    expect(dup).toMatchObject({
      type: "DUPLICATE_KEY",
      key: "auth.login",
      locale: "en",
      location: {
        filePath: "public/locales/en/auth.json",
        line: 3,
        column: 3,
      },
    });

    // 2. fix --dry-run previews without modifying disk
    const dryRes = await execCli(["fix", "--dry-run", "--json"], repoDir);
    expect(dryRes.exitCode).toBe(0);
    const dryJson = JSON.parse(dryRes.stdout) as {
      dryRun: boolean;
      totalRemovedKeys: number;
      modifiedFiles: Array<{ filePath: string; removedKeys: string[] }>;
    };
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.totalRemovedKeys).toBe(2);
    expect(dryJson.modifiedFiles[0]?.removedKeys).toEqual(["dead_a", "dead_b"]);
    expect(await readFile(join(repoDir, "public", "locales", "en", "auth.json"), "utf8")).toBe(authJson);

    // 3. fix --max-deletions 1 blocks when 2 deletions are planned
    const maxDelBlocked = await execCli(["fix", "--max-deletions", "1"], repoDir);
    expect(maxDelBlocked.exitCode).toBe(1);
    expect(maxDelBlocked.stderr).toContain("maxDeletions");

    // 4. Malformed TSX blocks fix unless --force
    await writeFile(join(repoDir, "src", "Broken.tsx"), `export function B() { return <div><span></div>; }`);
    const brokenFix = await execCli(["fix"], repoDir);
    expect(brokenFix.exitCode).toBe(1);
    expect(brokenFix.stderr).toContain("parse error");
    await rm(join(repoDir, "src", "Broken.tsx"));

    // 5. fix --backup writes .bak file and prunes cleanly
    const backupFix = await execCli(["fix", "--backup"], repoDir);
    expect(backupFix.exitCode).toBe(0);
    const bakContent = await readFile(join(repoDir, "public", "locales", "en", "auth.json.bak"), "utf8");
    expect(bakContent).toBe(authJson);

    // 6. Unknown subcommand exits 2
    const unknownCmd = await execCli(["chekc"], repoDir);
    expect(unknownCmd.exitCode).toBe(2);
  }, 20_000);

  it("blocks fix on 0 source files unless --force, and supports monorepo multi-path --src", async () => {
    const repoDir = await createTempFixture("monorepo-and-empty-src");
    await mkdir(join(repoDir, "packages", "web", "src"), { recursive: true });
    await mkdir(join(repoDir, "packages", "shared", "src"), { recursive: true });
    await mkdir(join(repoDir, "empty-src"), { recursive: true });
    await mkdir(join(repoDir, "locales"), { recursive: true });

    await writeFile(
      join(repoDir, "packages", "web", "src", "Page.tsx"),
      `export const Page = () => t("web.title");\n`
    );
    await writeFile(
      join(repoDir, "packages", "shared", "src", "Btn.tsx"),
      `export const Btn = () => t("shared.save");\n`
    );
    await writeFile(
      join(repoDir, "locales", "en.json"),
      JSON.stringify({ web: { title: "Web" }, shared: { save: "Save" } }, null, 2)
    );

    const monoCheck = await execCli(
      ["check", "--src", "packages/web/src,packages/shared/src", "--ci"],
      repoDir
    );
    expect(monoCheck.exitCode).toBe(0);

    const emptyFix = await execCli(["fix", "--src", "empty-src"], repoDir);
    expect(emptyFix.exitCode).toBe(1);
    expect(emptyFix.stderr).toContain("No source files");
  }, 20_000);

  it("loads and validates globalInterpolationVars from config and rejects invalid values with exit code 2", async () => {
    const repoDir = await createTempFixture("global-vars-cfg");
    await mkdir(join(repoDir, "src"), { recursive: true });
    await mkdir(join(repoDir, "locales"), { recursive: true });

    await writeFile(
      join(repoDir, "src", "Home.tsx"),
      `export const Home = () => t("home.title");\n`
    );
    await writeFile(
      join(repoDir, "locales", "en.json"),
      JSON.stringify({ home: { title: "Welcome to {{appName}}" } }, null, 2)
    );
    await writeFile(
      join(repoDir, "i18n-ast-lint.config.json"),
      JSON.stringify({ globalInterpolationVars: ["appName"] }, null, 2)
    );

    const validRes = await execCli(["check", "--ci", "--json"], repoDir);
    expect(validRes.exitCode).toBe(0);
    const validReport = JSON.parse(validRes.stdout) as LintReport;
    expect(validReport.diagnostics).toEqual([]);

    // Invalid empty string entry must exit with code 2
    await writeFile(
      join(repoDir, "i18n-ast-lint.config.json"),
      JSON.stringify({ globalInterpolationVars: [""] }, null, 2)
    );
    const invalidRes = await execCli(["check"], repoDir);
    expect(invalidRes.exitCode).toBe(2);
    expect(invalidRes.stderr).toContain("globalInterpolationVars");
  }, 20_000);
});
