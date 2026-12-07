# Test & Verification Results — `i18n-ast-lint` (`v0.1.2`)

**Verification Date:** 2026-12-07  
**Node / Package Manager:** Node `v22.23.2`, `pnpm 9.15.4`, Windows `win32 10.0.26300` (`x64`)

---

## 1. Test Suite Results (Post-Stabilization Pass from `7c4c08f`)

### A. Default Correctness Suite (`corepack pnpm test` -> `vitest run`) — **14 / 14 Files, 92 / 92 Tests Passing**

| Test File | Tests Passed | Duration | Notes |
| :--- | :---: | ---: | :--- |
| `packages/core/tests/unit/scope-and-imports.test.ts` | 9 / 9 | 113 ms | Block/catch/loop/switch/accessor/`var` scopes, shadowing, import aliases, `UNRESOLVED_KEY` guards, TSX parse errors |
| `packages/core/tests/unit/patterns-and-suppressions.test.ts` | 7 / 7 | 99 ms | `keyPrefix`, plural suffixes, `context`, `returnObjects`, `formatMessage`, suppressions |
| `packages/core/tests/unit/type-aware.test.ts` | 14 / 14 | 118 ms | Tier A `LocalTypeResolver`, nested consts, element access, generics, `MAX_TYPE_DEPTH = 16`, no key fabrication |
| `packages/core/tests/unit/flattener.test.ts` | 6 / 6 | 35 ms | Iterative 500-depth JSON, `KEY_COLLISION`, `allEntries`, `DUPLICATE_KEY`, `LocaleParseError` coords |
| `packages/core/tests/unit/interpolation.test.ts` | 10 / 10 | 54 ms | Double/triple braces, `'{{appName}}'` single-quoted i18next fix, ICU `'{}'`/`''` escapes, rich-text `<tag>`, `$t(...)` nesting, `INVALID_ICU_SYNTAX` |
| `packages/core/tests/unit/quality-diagnostics.test.ts` | 4 / 4 | 64 ms | `EMPTY_VALUE`, `DUPLICATE_KEY`, `CALLSITE_INTERPOLATION_MISMATCH`, `globalInterpolationVars` |
| `packages/core/tests/unit/fixer.test.ts` | 8 / 8 | 299 ms | 4-space/tab/CRLF/single-line formatting, array indices, collisions, cascade empties, 500-key ~700 KB batch prune `< 1s`, AST-reuse safety & malformed JSON rejection |
| `packages/core/tests/unit/sync.test.ts` | 3 / 3 | 12 ms | Missing-key sync, placeholders, formatting preservation |
| `packages/core/tests/regression/adversarial.test.ts` | 10 / 10 | 100 ms | Shadowing, dynamic guards, collisions, malformed inputs |
| `packages/core/tests/unit/property-fuzz.test.ts` | 4 / 4 | 174 ms | Seeded PRNG collision invariance, pruning invariants, determinism, malformed JSON & fuzz crash immunity |
| `packages/cli/tests/sarif-and-diagnostics.test.ts` | 1 / 1 | 40 ms | SARIF 2.1.0 schema, `ruleIndex`, normalized URIs, suggestions |
| `packages/cli/tests/reporters-and-sync.e2e.test.ts` | 3 / 3 | 8,791 ms | CLI `sync` (`--dry-run`, `--placeholder`, `--copy-base`), `--format github`, `--format sarif` |
| `packages/cli/tests/type-aware.e2e.test.ts` | 6 / 6 | 19,920 ms | Cross-file unions, `paths`, generics, missing tsconfig exit `2`, `AsExpression`, `references`, enums, template literals, `.d.ts`, `satisfies`, `WeakMap` hits, narrow vs full parity, **multi-project conflicting `@/*` paths + `Bundler`/`Node16` isolation + exclusive `reportGenMs` profiling** |
| `packages/cli/tests/cli.e2e.test.ts` | 7 / 7 | 20,835 ms | ESM repo, `--ci` exit `1`/`0`, namespaced `fix`, malformed JSON exit `2`, `UNRESOLVED_KEY`/`PARSE_ERROR`/0-src/`--max-deletions` guards, `--backup`, unknown cmd exit `2`, `globalInterpolationVars` config validation |
| **Total (`pnpm test`)** | **92 / 92** | **24.48 s** | **0 failed** |

### B. Isolated Performance Benchmark Suite (`corepack pnpm test:perf` -> `vitest run --config vitest.perf.config.ts`) — **1 / 1 File, 1 / 1 Test Passing**

| Test File | Tests Passed | Duration | Notes |
| :--- | :---: | ---: | :--- |
| `packages/core/tests/benchmarks/performance.test.ts` | 1 / 1 | 421 ms | 500-file scan + diff in **420 ms** (`< 500 ms` strict threshold, `fileParallelism: false`) |

- **Combined Total (`pnpm test` + `pnpm test:perf`):** **15 / 15 files, 93 / 93 tests passing, 0 failed, 0 flaky.**

---

## 2. Build, Typecheck & Packaging Checks

| Check | Command | Result | Details |
| :--- | :--- | :---: | :--- |
| **Monorepo Build** | `corepack pnpm build` | **Passed** | Built `@locale-lint/core` (`152.6 KB` ESM, `159.7 KB` CJS, `.d.ts`) and `i18n-ast-lint` (`210.8 KB` ESM, `219.1 KB` CJS, `219.4 KB` CLI bin, `.d.ts`) |
| **Core & CLI Typecheck** | `corepack pnpm typecheck` | **Passed** | Zero `tsc --noEmit` errors |
| **Playground Typecheck** | `corepack pnpm --filter @locale-lint/playground run typecheck` | **Passed** | Zero `tsc --noEmit` errors |
| **Package Audit (`core` & `cli`)** | `corepack pnpm audit:pkg` | **Passed** | `publint` v0.3.25 (`All good!`) & `@arethetypeswrong/cli` (`node10`, `node16 CJS`, `node16 ESM`, `bundler` all green) |
| **Browser Safety Check** | Node static scan on `packages/core/dist/index.{mjs,cjs}` | **Passed** | `hasNodeProto: false`, `hasNodeBuiltins: false` (`156,212 B` ESM / `163,488 B` CJS); CLI `bin.mjs` starts with `#!/usr/bin/env node` |
| **Clean Tarball Install Test** | `npm pack` + external `npm install` in isolated ESM app | **Passed** | `i18n-ast-lint-0.1.2.tgz` (`442,488 B`, 11 files); verified `--version` (`i18n-ast-lint/0.1.2`), `check --json`, `fix --dry-run --json`, `sync --dry-run --json`, ESM `import`, and CJS `require` |
