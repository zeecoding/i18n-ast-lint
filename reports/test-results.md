# Test, Build, Typecheck & Package Audit Results

**Timestamp:** 2026-12-07  
**Environment:** Windows, Node `v22.23.2`, `pnpm 9.15.4`, TypeScript `5.7.2` / `5.9.3` (workspace), Vitest `v2.1.9`

---

## 1. Summary of Final Verification Run

| Check | Command | Outcome | Details |
| :--- | :--- | :--- | :--- |
| **Production Build** | `corepack pnpm build` | **PASSED** | `@locale-lint/core` (`index.mjs` 149.39 KB, `index.cjs` 156.59 KB, `.d.ts`/`.d.cts` 16.60 KB) + `i18n-ast-lint` (`index.mjs` 195.24 KB, `index.cjs` 203.29 KB, `bin.mjs` 204.11 KB, `.d.ts`/`.d.cts` 22.75 KB) |
| **Typecheck (Packages)** | `corepack pnpm typecheck` | **PASSED** | `tsc --noEmit` exited `0` for `@locale-lint/core` and `i18n-ast-lint` |
| **Typecheck (Playground)** | `corepack pnpm --filter @locale-lint/playground run typecheck` | **PASSED** | `tsc --noEmit` exited `0` for `@locale-lint/playground` |
| **Test Suite** | `corepack pnpm test` | **PASSED** | **15 / 15** test files passed, **85 / 85** tests passed, **0** failed, **0** skipped (`13.41s` total) |
| **Package Audit** | `corepack pnpm audit:pkg` | **PASSED** | `publint` + `@arethetypeswrong/cli` (`attw`) passed with zero problems across `node10`, `node16 (CJS)`, `node16 (ESM)`, and `bundler` for both `@locale-lint/core` and `i18n-ast-lint` |
| **Browser Safety** | Node bundle scan of `packages/core/dist/index.{mjs,cjs}` | **PASSED** | Zero `node:` protocol imports and zero Node built-in `require`/`from` calls |
| **Clean External Install** | `npm pack` + `npm install i18n-ast-lint-0.1.2.tgz` in fresh project | **PASSED** | Verified `--version`, `check --json`, `fix --dry-run --json`, `sync --dry-run --json`, ESM `import`, CJS `require`, and `#!/usr/bin/env node` shebang |

---

## 2. Detailed Test Suite Breakdown (`corepack pnpm test`)

| Test File | Tests | Passed | Failed | Skipped | Duration |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `packages/core/tests/unit/interpolation.test.ts` | 9 | 9 | 0 | 0 | 41 ms |
| `packages/core/tests/unit/flattener.test.ts` | 6 | 6 | 0 | 0 | 42 ms |
| `packages/core/tests/unit/quality-diagnostics.test.ts` | 3 | 3 | 0 | 0 | 60 ms |
| `packages/core/tests/unit/scope-and-imports.test.ts` | 9 | 9 | 0 | 0 | 83 ms |
| `packages/core/tests/unit/type-aware.test.ts` | 14 | 14 | 0 | 0 | 96 ms |
| `packages/core/tests/unit/patterns-and-suppressions.test.ts` | 7 | 7 | 0 | 0 | 84 ms |
| `packages/core/tests/regression/adversarial.test.ts` | 10 | 10 | 0 | 0 | 111 ms |
| `packages/core/tests/unit/property-fuzz.test.ts` | 4 | 4 | 0 | 0 | 250 ms |
| `packages/core/tests/unit/fixer.test.ts` | 5 | 5 | 0 | 0 | 48 ms |
| `packages/core/tests/unit/sync.test.ts` | 3 | 3 | 0 | 0 | 15 ms |
| `packages/cli/tests/sarif-and-diagnostics.test.ts` | 1 | 1 | 0 | 0 | 51 ms |
| `packages/core/tests/benchmarks/performance.test.ts` | 1 | 1 | 0 | 0 | 461 ms |
| `packages/cli/tests/reporters-and-sync.e2e.test.ts` | 3 | 3 | 0 | 0 | 6,557 ms |
| `packages/cli/tests/type-aware.e2e.test.ts` | 4 | 4 | 0 | 0 | 7,755 ms |
| `packages/cli/tests/cli.e2e.test.ts` | 6 | 6 | 0 | 0 | 12,456 ms |
| **Total** | **85** | **85** | **0** | **0** | — |

---

## 3. Scale Performance Measurements (`reports/raw/performance-bench.json`)

Measured on Node `v22.23.2` using built `@locale-lint/core` (`dist/index.mjs`) and `i18n-ast-lint` (`dist/index.mjs`):

### Standard AST Scan + Flatten + Diff + Fix

| Source Files | Keys | Scan (ms) | Flatten 2 Locales (ms) | Analyze/Diff (ms) | Combined `scan + analyze` (ms) | Fix 10% Keys (ms) | Heap Used (MB) | RSS (MB) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 300 | 48.23 | 5.43 | 7.47 | 55.70 | 24.34 (10 keys) | 36.02 | 92.22 |
| 500 | 1,500 | 108.50 | 7.46 | 28.66 | 137.16 | 84.32 (50 keys) | 50.39 | 115.64 |
| 1,000 | 3,000 | 130.27 | 16.63 | 47.92 | 178.19 | 339.08 (100 keys) | 75.42 | 138.34 |
| 5,000 | 15,000 | 441.39 | 99.45 | 292.03 | 733.42 | 10,690.97 (500 keys) | 229.87 | 397.41 |

### `--type-aware` (`ts.createProgram`) Scale Measurements

| Source Files | Keys | Total `runCheck` Wall Time (ms) | Heap Used (MB) | RSS (MB) |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 200 | 2,585.44 | 122.27 | 202.16 |
| 500 | 1,000 | 3,191.12 | 139.58 | 240.39 |

---

## 4. Clean External Tarball Installation Verification

Packed `i18n-ast-lint-0.1.2.tgz` (`404,556` bytes packed, `2,086,145` bytes unpacked, `11` entries: `LICENSE`, `README.md`, `package.json`, `dist/bin.mjs` + map, `dist/index.mjs` + map, `dist/index.cjs` + map, `dist/index.d.ts`, `dist/index.d.cts`) and installed into a clean external `"type": "module"` project:
- `i18n-ast-lint --version`: `i18n-ast-lint/0.1.2 win32-x64 node-v22.23.2`
- `i18n-ast-lint check --json`: detected `unusedCount: 1`, `missingCount: 1` (`exitCode: 1`)
- `i18n-ast-lint fix --dry-run --json`: `totalRemovedKeys: 1` (`exitCode: 0`)
- `i18n-ast-lint sync --dry-run --json`: `totalAddedKeys: 1` (`exitCode: 0`)
- ESM `import { scanSource, analyzeProject } from "i18n-ast-lint"`: `function function`
- CJS `require("i18n-ast-lint")`: `function function`
