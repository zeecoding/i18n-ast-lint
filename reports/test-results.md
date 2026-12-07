# Test & Verification Results — `i18n-ast-lint` (`v0.1.2`)

**Verification Date:** 2026-12-07  
**Node / Package Manager:** Node `v22.23.2`, `pnpm 9.15.4`, Windows `win32 10.0.26300` (`x64`)

---

## 1. Test Suite Results

### A. Sequential Run (`npx vitest run --no-file-parallelism`) — **15 / 15 Files, 91 / 91 Tests Passing**

| Test File | Tests Passed | Duration | Notes |
| :--- | :---: | ---: | :--- |
| `packages/core/tests/unit/scope-and-imports.test.ts` | 9 / 9 | 80 ms | Block/catch/loop/switch/accessor/`var` scopes, shadowing, import aliases, `UNRESOLVED_KEY` guards, TSX parse errors |
| `packages/core/tests/unit/patterns-and-suppressions.test.ts` | 7 / 7 | 60 ms | `keyPrefix`, plural suffixes, `context`, `returnObjects`, `formatMessage`, suppressions |
| `packages/core/tests/unit/type-aware.test.ts` | 14 / 14 | 82 ms | Tier A `LocalTypeResolver`, nested consts, element access, generics, `MAX_TYPE_DEPTH = 16`, no key fabrication |
| `packages/core/tests/unit/flattener.test.ts` | 6 / 6 | 36 ms | Iterative 500-depth JSON, `KEY_COLLISION`, `allEntries`, `DUPLICATE_KEY`, `LocaleParseError` coords |
| `packages/core/tests/unit/interpolation.test.ts` | 10 / 10 | 46 ms | Double/triple braces, `'{{appName}}'` single-quoted i18next fix, ICU `'{}'`/`''` escapes, rich-text `<tag>`, `$t(...)` nesting, `INVALID_ICU_SYNTAX` |
| `packages/core/tests/unit/quality-diagnostics.test.ts` | 4 / 4 | 58 ms | `EMPTY_VALUE`, `DUPLICATE_KEY`, `CALLSITE_INTERPOLATION_MISMATCH`, `globalInterpolationVars` |
| `packages/core/tests/unit/fixer.test.ts` | 7 / 7 | 223 ms | 4-space/tab/CRLF/single-line formatting, array indices, collisions, cascade empties, 500-key ~700 KB batch prune `< 1s` |
| `packages/core/tests/unit/sync.test.ts` | 3 / 3 | 14 ms | Missing-key sync, placeholders, formatting preservation |
| `packages/core/tests/regression/adversarial.test.ts` | 10 / 10 | 70 ms | Shadowing, dynamic guards, collisions, malformed inputs |
| `packages/core/tests/unit/property-fuzz.test.ts` | 4 / 4 | 168 ms | Seeded PRNG collision invariance, pruning invariants, determinism, malformed JSON & fuzz crash immunity |
| `packages/core/tests/benchmarks/performance.test.ts` | 1 / 1 | 390 ms | 500-file scan + diff in **388 ms** (`< 500 ms` budget) |
| `packages/cli/tests/sarif-and-diagnostics.test.ts` | 1 / 1 | 47 ms | SARIF 2.1.0 schema, `ruleIndex`, normalized URIs, suggestions |
| `packages/cli/tests/reporters-and-sync.e2e.test.ts` | 3 / 3 | 6,769 ms | CLI `sync` (`--dry-run`, `--placeholder`, `--copy-base`), `--format github`, `--format sarif` |
| `packages/cli/tests/type-aware.e2e.test.ts` | 5 / 5 | 11,052 ms | Cross-file unions, `paths`, generics, missing tsconfig exit `2`, `AsExpression`, `references`, enums, template literals, `.d.ts`, `satisfies`, `WeakMap` hits, narrow vs full parity |
| `packages/cli/tests/cli.e2e.test.ts` | 7 / 7 | 17,572 ms | ESM repo, `--ci` exit `1`/`0`, namespaced `fix`, malformed JSON exit `2`, `UNRESOLVED_KEY`/`PARSE_ERROR`/0-src/`--max-deletions` guards, `--backup`, unknown cmd exit `2`, `globalInterpolationVars` config validation |
| **Total (Sequential)** | **91 / 91** | **54.80 s** | **0 failed** |

### B. Full Parallel Run (`corepack pnpm test` -> `vitest run`) — **14 / 15 Files, 90 / 91 Tests Passing**
- All 14 functional unit, regression, fuzz, SARIF, and E2E test files (including `type-aware.e2e.test.ts` 5/5, `cli.e2e.test.ts` 7/7, and `fixer.test.ts` 7/7) passed in parallel (`24.22 s` wall time).
- `packages/core/tests/benchmarks/performance.test.ts` measured `773.83 ms` (`> 500 ms`) solely due to CPU contention across parallel Vitest workers spawning CLI child processes concurrently; passes cleanly standalone (`407 ms`) and under `--no-file-parallelism` (`388 ms`).

---

## 2. Build, Typecheck & Packaging Checks

| Check | Command | Result | Details |
| :--- | :--- | :---: | :--- |
| **Monorepo Build** | `corepack pnpm build` | **Passed** | Built `@locale-lint/core` (`152.6 KB` ESM, `159.7 KB` CJS, `.d.ts`) and `i18n-ast-lint` (`203.3 KB` ESM, `211.6 KB` CJS, `212.0 KB` CLI bin, `.d.ts`) |
| **Core & CLI Typecheck** | `corepack pnpm typecheck` | **Passed** | Zero `tsc --noEmit` errors |
| **Playground Typecheck** | `corepack pnpm --filter @locale-lint/playground run typecheck` | **Passed** | Zero `tsc --noEmit` errors |
| **Package Audit (`core` & `cli`)** | `corepack pnpm audit:pkg` | **Passed** | `publint` v0.3.25 (`All good!`) & `@arethetypeswrong/cli` (`node10`, `node16 CJS`, `node16 ESM`, `bundler` all green) |
| **Browser Safety Check** | Node static scan on `packages/core/dist/index.{mjs,cjs}` | **Passed** | `hasNodeProto: false`, `hasNodeBuiltins: false` (`156,265 B` ESM / `163,553 B` CJS); CLI `bin.mjs` starts with `#!/usr/bin/env node` |
| **Clean Tarball Install Test** | `npm pack` + external `npm install` in isolated ESM app | **Passed** | `i18n-ast-lint-0.1.2.tgz` (`424,707 B`, 11 files); verified `--version` (`i18n-ast-lint/0.1.2`), `check --json`, `fix --dry-run --json`, `sync --dry-run --json`, ESM `import`, and CJS `require` |
