import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { LintReport } from "@locale-lint/core";
import { runCheck } from "../src/index.js";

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

describe("Phase 1 (Tier B): --type-aware Full ts.Program Cross-File Resolution", () => {
  const tempDirs: string[] = [];

  async function createTempFixture(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), `locale-lint-ta-${prefix}-`));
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

  it("resolves cross-file imported union types, tsconfig paths aliases, and imported as-const key objects under --type-aware", async () => {
    const repoDir = await createTempFixture("cross-file");
    await mkdir(join(repoDir, "src", "types"), { recursive: true });
    await mkdir(join(repoDir, "locales"), { recursive: true });

    await writeFile(
      join(repoDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "Bundler",
            jsx: "react-jsx",
            strict: true,
            baseUrl: ".",
            paths: {
              "@/*": ["src/*"],
            },
          },
          include: ["src"],
        },
        null,
        2
      )
    );

    await writeFile(
      join(repoDir, "src", "types", "order.ts"),
      `
      export type OrderStatus = "pending" | "shipped" | "cancelled";
      export interface Order {
        id: string;
        status: OrderStatus;
      }
      export const AUTH_KEYS = {
        LOGIN: "auth.login",
      } as const;
      `
    );

    await writeFile(
      join(repoDir, "src", "OrderBadge.tsx"),
      `
      import type { Order } from "@/types/order";
      import { AUTH_KEYS } from "./types/order";

      declare function t(key: string): string;

      export function OrderBadge({ order }: { order: Order }) {
        return (
          <div>
            <span>{t(\`status.\${order.status}\`)}</span>
            <button>{t(AUTH_KEYS.LOGIN)}</button>
          </div>
        );
      }
      `
    );

    const initialEn = JSON.stringify(
      {
        auth: {
          login: "Sign in",
        },
        status: {
          pending: "Pending",
          shipped: "Shipped",
          legacy_archived: "Archived",
        },
      },
      null,
      2
    );
    await writeFile(join(repoDir, "locales", "en.json"), initialEn);

    // 1. Default mode (Tier A): protects status.* prefix and hints --type-aware
    const defaultCheck = await execCli(["check", "--json"], repoDir);
    const defaultReport = JSON.parse(defaultCheck.stdout) as LintReport;
    const dyn = defaultReport.diagnostics.find((d) => d.type === "DYNAMIC_KEY_DETECTED");
    expect(dyn?.key).toBe("status.");
    expect(dyn?.message).toContain("--type-aware");

    // 2. --type-aware mode (Tier B): resolves cross-file union & imported AUTH_KEYS.LOGIN
    const typeAwareCheck = await execCli(["check", "--type-aware", "--json"], repoDir);
    expect(typeAwareCheck.exitCode).toBe(1);
    const taReport = JSON.parse(typeAwareCheck.stdout) as LintReport;

    const unused = taReport.diagnostics.filter((d) => d.type === "UNUSED_KEY").map((d) => d.key);
    const missing = taReport.diagnostics.filter((d) => d.type === "MISSING_KEY").map((d) => d.key);
    expect(unused).toEqual(["status.legacy_archived"]);
    expect(missing).toEqual(["status.cancelled"]);

    // 3. fix --type-aware prunes ONLY status.legacy_archived and preserves active keys
    const fixRes = await execCli(["fix", "--type-aware"], repoDir);
    expect(fixRes.exitCode).toBe(0);
    const updatedEn = JSON.parse(await readFile(join(repoDir, "locales", "en.json"), "utf8"));
    expect(updatedEn).toEqual({
      auth: { login: "Sign in" },
      status: { pending: "Pending", shipped: "Shipped" },
    });
  }, 20_000);

  it("resolves generic constrained props (<T extends 'info' | 'error'>) under --type-aware", async () => {
    const repoDir = await createTempFixture("generics");
    await mkdir(join(repoDir, "src"), { recursive: true });
    await mkdir(join(repoDir, "locales"), { recursive: true });

    await writeFile(
      join(repoDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          jsx: "react-jsx",
          strict: true,
        },
        include: ["src"],
      })
    );

    await writeFile(
      join(repoDir, "src", "Alert.tsx"),
      `
      declare function t(key: string): string;
      export function Alert<T extends "info" | "error">({ level }: { level: T }) {
        return <div>{t(\`alert.\${level}\`)}</div>;
      }
      `
    );

    await writeFile(
      join(repoDir, "locales", "en.json"),
      JSON.stringify({
        alert: {
          info: "Info",
          error: "Error",
          obsolete: "Old",
        },
      })
    );

    const res = await execCli(["check", "--type-aware", "--json"], repoDir);
    expect(res.exitCode).toBe(1);
    const report = JSON.parse(res.stdout) as LintReport;
    expect(report.diagnostics.map((d) => ({ type: d.type, key: d.key }))).toEqual([
      { type: "UNUSED_KEY", key: "alert.obsolete" },
    ]);
  }, 20_000);

  it("exits with code 2 when --type-aware is passed with a missing explicit --tsconfig", async () => {
    const repoDir = await createTempFixture("missing-tsconfig");
    await mkdir(join(repoDir, "src"), { recursive: true });
    await mkdir(join(repoDir, "locales"), { recursive: true });
    await writeFile(join(repoDir, "src", "App.tsx"), `export const x = 1;\n`);
    await writeFile(join(repoDir, "locales", "en.json"), `{}\n`);

    const res = await execCli(
      ["check", "--type-aware", "--tsconfig", "tsconfig.missing.json"],
      repoDir
    );
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("tsconfig");
  }, 20_000);

  it("preserves AsExpression types and resolves solution-style tsconfig.json references under --type-aware", async () => {
    const repoDir = await createTempFixture("refs-and-as");
    await mkdir(join(repoDir, "packages", "app", "src"), { recursive: true });
    await mkdir(join(repoDir, "locales"), { recursive: true });

    await writeFile(
      join(repoDir, "tsconfig.json"),
      JSON.stringify({
        files: [],
        references: [{ path: "./packages/app" }],
      })
    );
    await writeFile(
      join(repoDir, "packages", "app", "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          jsx: "react-jsx",
          strict: true,
        },
        include: ["src"],
      })
    );
    await writeFile(
      join(repoDir, "packages", "app", "src", "Widget.tsx"),
      `
      declare function t(key: string): string;
      export function Widget({ raw }: { raw: string }) {
        return <span>{t(\`kind.\${raw as "alpha" | "beta"}\`)}</span>;
      }
      `
    );
    await writeFile(
      join(repoDir, "locales", "en.json"),
      JSON.stringify({
        kind: {
          alpha: "Alpha",
          beta: "Beta",
          unused_gamma: "Gamma",
        },
      })
    );

    const res = await execCli(
      ["check", "--type-aware", "--src", "packages/app/src", "--json"],
      repoDir
    );
    expect(res.exitCode).toBe(1);
    const report = JSON.parse(res.stdout) as LintReport;
    expect(report.diagnostics.map((d) => ({ type: d.type, key: d.key }))).toEqual([
      { type: "UNUSED_KEY", key: "kind.unused_gamma" },
    ]);
  }, 20_000);

  it("resolves enums, template literal types, ambient .d.ts, satisfies expressions, WeakMap cache hits, and matches narrowRoots vs full roots", async () => {
    const repoDir = await createTempFixture("advanced-ta");
    await mkdir(join(repoDir, "src", "types"), { recursive: true });
    await mkdir(join(repoDir, "locales"), { recursive: true });

    await writeFile(
      join(repoDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          jsx: "react-jsx",
          strict: true,
        },
        include: ["src"],
      })
    );

    await writeFile(
      join(repoDir, "src", "global.d.ts"),
      `declare type GlobalTier = "free" | "pro";\n`
    );

    await writeFile(
      join(repoDir, "src", "types", "catalog.ts"),
      `
      export const enum Role {
        Admin = "admin",
        Member = "member",
      }
      export type Scope = "read" | "write";
      export type PermKey = \`perm.\${Scope}\`;
      export const BUTTON_KEYS = {
        SAVE: "btn.save",
        CANCEL: "btn.cancel",
      } as const satisfies Record<string, string>;
      `
    );

    await writeFile(
      join(repoDir, "src", "Dashboard.tsx"),
      `
      import type { PermKey } from "./types/catalog";
      import { BUTTON_KEYS, Role } from "./types/catalog";

      declare function t(key: string): string;

      export function Dashboard({
        role,
        tier,
        perm,
        raw,
      }: {
        role: Role;
        tier: GlobalTier;
        perm: PermKey;
        raw: string;
      }) {
        const asserted = raw as "fast" | "slow";
        const sat = ("extra" satisfies "extra" | "other");
        return (
          <div>
            <span>{t(\`role.\${role}\`)}</span>
            <span>{t(\`role.\${role}\`)}</span>
            <span>{t(\`tier.\${tier}\`)}</span>
            <span>{t(perm)}</span>
            <span>{t(\`mode.\${asserted}\`)}</span>
            <span>{t(\`sat.\${sat}\`)}</span>
            <button>{t(BUTTON_KEYS.SAVE)}</button>
            <button>{t(BUTTON_KEYS.CANCEL)}</button>
          </div>
        );
      }
      `
    );

    await writeFile(
      join(repoDir, "locales", "en.json"),
      JSON.stringify({
        role: { admin: "Admin", member: "Member" },
        tier: { free: "Free", pro: "Pro" },
        perm: { read: "Read", write: "Write" },
        mode: { fast: "Fast", slow: "Slow" },
        sat: { extra: "Extra" },
        btn: { save: "Save", cancel: "Cancel" },
      })
    );

    const narrowRes = await runCheck(repoDir, {
      typeAware: true,
      profile: true,
      narrowRoots: true,
    });
    const fullRes = await runCheck(repoDir, {
      typeAware: true,
      profile: true,
      narrowRoots: false,
    });

    expect(narrowRes.report.diagnostics).toEqual([]);
    expect(fullRes.report.diagnostics).toEqual([]);
    expect(narrowRes.exitCode).toBe(0);
    expect(narrowRes.profile).toBeDefined();
    expect(narrowRes.profile!.timingMode).toBe("exclusive");
    expect(narrowRes.profile!.reportGenMs).toBeUndefined();
    expect(narrowRes.profile!.typeQueryCount).toBeGreaterThan(0);
    expect(narrowRes.profile!.cacheHits).toBeGreaterThan(0);
  }, 20_000);

  it("isolates multiple referenced projects with conflicting @/* paths, different moduleResolution, cross-project imports, ambient .d.ts, and measures reportGenMs accurately", async () => {
    const repoDir = await createTempFixture("multi-project-refs");
    await mkdir(join(repoDir, "packages", "shared", "src"), { recursive: true });
    await mkdir(join(repoDir, "packages", "app-a", "src"), { recursive: true });
    await mkdir(join(repoDir, "packages", "app-b", "src"), { recursive: true });
    await mkdir(join(repoDir, "locales"), { recursive: true });

    // Solution-style root tsconfig referencing 3 projects
    await writeFile(
      join(repoDir, "tsconfig.json"),
      JSON.stringify({
        files: [],
        references: [
          { path: "./packages/shared" },
          { path: "./packages/app-a" },
          { path: "./packages/app-b" },
        ],
      })
    );

    // Shared package exporting a cross-project union type
    await writeFile(
      join(repoDir, "packages", "shared", "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          composite: true,
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
        },
        include: ["src"],
      })
    );
    await writeFile(
      join(repoDir, "packages", "shared", "src", "statuses.ts"),
      `export type SharedStatus = "ready" | "paused";\n`
    );

    // App A: moduleResolution Bundler + `@/*` mapped to app-a/src/* + project-specific ambient .d.ts
    await writeFile(
      join(repoDir, "packages", "app-a", "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          jsx: "react-jsx",
          strict: true,
          baseUrl: ".",
          paths: {
            "@/*": ["src/*"],
          },
        },
        include: ["src"],
        references: [{ path: "../shared" }],
      })
    );
    await writeFile(
      join(repoDir, "packages", "app-a", "src", "env.d.ts"),
      `declare type AppAAmbient = "banner" | "modal";\n`
    );
    await writeFile(
      join(repoDir, "packages", "app-a", "src", "kinds.ts"),
      `export type LocalKind = "alpha" | "beta";\n`
    );
    await writeFile(
      join(repoDir, "packages", "app-a", "src", "ViewA.tsx"),
      `
      import type { LocalKind } from "@/kinds";
      import type { SharedStatus } from "../../shared/src/statuses";

      declare function t(key: string): string;

      export function ViewA({ k, s, a }: { k: LocalKind; s: SharedStatus; a: AppAAmbient }) {
        return (
          <div>
            <span>{t(\`a.\${k}\`)}</span>
            <span>{t(\`shared.\${s}\`)}</span>
            <span>{t(\`ambient.\${a}\`)}</span>
          </div>
        );
      }
      `
    );

    // App B: moduleResolution Node16 + conflicting `@/*` mapped to app-b/src/* (same alias, different target!)
    await writeFile(
      join(repoDir, "packages", "app-b", "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "Node16",
          moduleResolution: "Node16",
          jsx: "react-jsx",
          strict: true,
          baseUrl: ".",
          paths: {
            "@/*": ["src/*"],
          },
        },
        include: ["src"],
      })
    );
    await writeFile(
      join(repoDir, "packages", "app-b", "src", "kinds.ts"),
      `export type LocalKind = "gamma" | "delta";\n`
    );
    await writeFile(
      join(repoDir, "packages", "app-b", "src", "ViewB.tsx"),
      `
      import type { LocalKind } from "@/kinds.js";

      declare function t(key: string): string;

      export function ViewB({ k }: { k: LocalKind }) {
        return <span>{t(\`b.\${k}\`)}</span>;
      }
      `
    );

    await writeFile(
      join(repoDir, "locales", "en.json"),
      JSON.stringify(
        {
          a: { alpha: "Alpha", beta: "Beta" },
          b: { gamma: "Gamma", delta: "Delta" },
          shared: { ready: "Ready", paused: "Paused" },
          ambient: { banner: "Banner", modal: "Modal" },
          unused_extra: "Dead",
        },
        null,
        2
      )
    );

    const narrowRes = await runCheck(repoDir, {
      srcDir: ["packages/app-a/src", "packages/app-b/src"],
      typeAware: true,
      profile: true,
      narrowRoots: true,
      reportFormat: "json",
    });
    const fullRes = await runCheck(repoDir, {
      srcDir: ["packages/app-a/src", "packages/app-b/src"],
      typeAware: true,
      profile: true,
      narrowRoots: false,
    });

    expect(narrowRes.report.diagnostics.map((d) => ({ type: d.type, key: d.key }))).toEqual([
      { type: "UNUSED_KEY", key: "unused_extra" },
    ]);
    expect(fullRes.report.diagnostics.map((d) => ({ type: d.type, key: d.key }))).toEqual([
      { type: "UNUSED_KEY", key: "unused_extra" },
    ]);
    expect(narrowRes.profile).toBeDefined();
    expect(narrowRes.profile!.projectProgramCount).toBe(2);
    expect(narrowRes.profile!.timingMode).toBe("exclusive");
    expect(narrowRes.profile!.createProgramMs).toBeGreaterThan(0);
    expect(narrowRes.profile!.reportGenMs).toBeTypeOf("number");
    expect(narrowRes.profile!.reportGenMs).toBeGreaterThanOrEqual(0);
    expect(narrowRes.formattedReport).toBeDefined();
    expect(JSON.parse(narrowRes.formattedReport!).summary.unusedCount).toBe(1);
    expect(fullRes.profile!.reportGenMs).toBeUndefined();
  }, 30_000);
});
