# Final Engineering Audit — `i18n-ast-lint` (`v0.1.2`, commit `7b2502b`)

**Audit Date:** 2026-12-07  
**Baseline Commit:** `7b2502b` (`Harden AST scope tracking, collision-safe locale pruning, type/ICU checks, benchmarks, and docs`)  
**Package Version:** `0.1.2` (preserved)

---

## 1. Starting Verification Snapshot (Before Any New Changes)

- **Git Status**: Clean working tree on `main`, matching `origin/main` at `7b2502b`.
- **Typecheck (`corepack pnpm typecheck`)**: Passed (`@locale-lint/core` and `i18n-ast-lint`).
- **Full Parallel Test Suite (`corepack pnpm test`)**:
  - 13 of 15 files passed (83 of 85 tests).
  - 2 contention-sensitive failures under parallel Vitest worker saturation on Windows:
    1. `packages/core/tests/benchmarks/performance.test.ts` — `1478.98ms` vs `< 500ms` under parallel CPU contention (**passes standalone at `407ms`**).
    2. `packages/cli/tests/type-aware.e2e.test.ts` (`resolves cross-file imported union types...`) — timed out at `21584ms` vs `20000ms` timeout under parallel CPU contention (**passes standalone in `4261ms`, full file in `8.34s`**).

---

## 2. Issue Classification Status Matrix

### A. Still Broken (Confirmed Bugs)

1. **Single-Quoted i18next Double/Triple-Brace Placeholders (`packages/core/src/locales/interpolation.ts:145-178`)** — **Still broken**
   - `stripIcuQuotedLiterals()` enters ICU single-quote escape skipping whenever `ch === "'" && (next === "{" || next === "}")`.
   - When an i18next string wraps a double- or triple-brace placeholder in single quotes (e.g., `'{{appName}}'`, `'{{- html}}'`, `'{{{raw}}}'` — observed in `cal.com` `en/common.json`), `'{{` triggers ICU quote stripping and swallows `{{appName}}`.
   - Meanwhile, target locales without single quotes (`"{{appName}}"`) extract `["appName"]`, producing a false-positive `INTERPOLATION_MISMATCH`.

2. **Missing `globalInterpolationVars` Configuration Option (`packages/core/src/types.ts`, `engine/diff.ts`, `packages/cli/src/config.ts`)** — **Still broken**
   - Section 6 (`CALLSITE_INTERPOLATION_MISMATCH`) flags any placeholder present in `baseLocale` that is missing from a call site's explicit options object.
   - Codebases that inject global interpolation variables via wrapper hooks or i18next config (such as `appName` in `cal.com`) suffer unavoidable false positives when `failOn.callsiteInterpolation` is enabled.
   - Requires `globalInterpolationVars?: string[]` excluded from `CALLSITE_INTERPOLATION_MISMATCH` missing-variable checks while continuing to check `INTERPOLATION_MISMATCH` across locales.

3. **Arithmetic Tally Inconsistency in Previous Benchmark Report (`reports/real-world-benchmarks.md:84`)** — **Still broken**
   - Line 84 contains an unedited draft note (`"17 ... = 21"`) instead of a programmatically computed tally.

---

### B. Partially Fixed / Performance Bottlenecks

1. **`pruneUnusedKeys` O(K * N) JSON Re-Parsing Bottleneck (`packages/core/src/engine/fixer.ts:75-128`)** — **Partially fixed (Correctness fixed, Performance bottleneck remains)**
   - Correctness & safety fixes from `7b2502b` (collision protection, `jsonPath` resolution, descending nested array index sorting, output validation) are in place.
   - However, `pruneUnusedKeys` still iterates key-by-key, calling `parseTree(currentText)`, `findNodeAtLocation`, `modify(currentText, ...)` and `applyEdits` on every deletion and every emptied parent (~10.7s measured previously for 500 keys on ~700 KB JSON).
   - Must be replaced with single-parse batch deletion range planning in one pass while preserving exact formatting, parent cleanup cascade, array element handling, and collision guards.

2. **`--type-aware` Full `ts.Program` Overhead & Missing Profiling (`packages/cli/src/type-resolver.ts`)** — **Partially fixed (Accuracy improved, Performance & observability lacking)**
   - `AsExpression` preservation and `tsconfig.json` `references` are already implemented.
   - Remaining gaps:
     - No opt-in phase-level profiling or file/query/cache telemetry.
     - No `skipLibCheck: true` default (unless user explicitly configures `skipLibCheck`).
     - Eagerly passes all `parsed.fileNames` + `references` files into `rootNames` even when scanning a narrower `srcDir`.
     - No program-scoped `WeakMap<ts.Expression, ResolvedTypeValues>` cache to avoid redundant `checker.getTypeAtLocation` + recursive expansion on repeated expressions.
     - `type-aware.e2e.test.ts` is slow enough under parallel CPU load to flirt with the 20s Vitest timeout.

3. **Parallel Vitest Contention in Benchmarks & E2E Tests (`performance.test.ts`, `diff.ts`)** — **Partially fixed**
   - `performance.test.ts` runs at `407ms` standalone vs `1479ms` when saturated by parallel E2E child processes.
   - `isKeyUsedOrProtected()` in `diff.ts:858-866` recomputes `stripPluralSuffix(key)` on every iteration of `dynamicPrefixes` instead of computing lazily once per key.

---

### C. Needs Additional Testing

1. **Single-Quoted i18next vs ICU Quoted Escape Edge Cases**: Combined strings like `"'{{a}}' and '{b}'"`, `"It's '{{appName}}'"`, `''{name}''`, `\\{escaped\\}`, unclosed `'{unclosed`, and cross-locale `'{{appName}}'` vs `"{{appName}}"`.
2. **`globalInterpolationVars` Validation & Semantics**: Invalid config shapes (`string`, `[""]`, `[123]`), dot-rooted placeholders (`{{appName.short}}`), and verification that `INTERPOLATION_MISMATCH` across locales is still enforced.
3. **Batch `pruneUnusedKeys` Formatting & Edge Cases**: Single-line JSON, 2-space, 4-space, tabs, CRLF, multi-level empty cascades, array runs (contiguous/non-contiguous/all elements), literal-dot keys, collisions, duplicates, missing paths, and equivalence with single-key `modify()`.
4. **Type-Aware Direct Unit/Integration Coverage**: Cross-file unions, `paths`, `references`, ambient `.d.ts`, generics, enums, template literal types, `as const`, `import type`, `AsExpression`, `SatisfiesExpression`, and `WeakMap` cache behavior.

---

### D. Already Fixed (Verified in `7b2502b` Code & Tests)

1. **Lexical Scope & Shadowing Boundaries (`scope.ts`, `scanner.ts`, `extractors.ts`)** — **Already fixed** (`scope-and-imports.test.ts` 9/9 passing): block/catch/loop/switch/constructor/accessor scopes, `var` hoisting, non-translation parameter/catch/local shadowing, non-i18n imports, receiver-restricted `formatMessage`, import aliases/namespaces, `createTranslator`, `keyPrefix` + `defaultNamespace`, empty-head/partial-unresolved `UNRESOLVED_KEY`, underscore template tails (`booking_`).
2. **Locale Flattening & Namespaced Locations (`flattener.ts`, `diff.ts`, `fs-walker.ts`)** — **Already fixed**: iterative DFS, `KEY_COLLISION` + `allEntries`, `LocaleParseError` line/column, `LocaleFileUnit` preserving per-file `DUPLICATE_KEY` lines.
3. **CLI Fix Guards & `LocalTypeResolver` Fabrication (`cli/src/index.ts`, `local-types.ts`)** — **Already fixed**: `PARSE_ERROR`/zero-source/`maxDeletions`/`maxDeletionRatio`/`--backup`, no fabricated non-literal keys, `MAX_TYPE_DEPTH = 16`.
4. **Reporters & `$t(...)` Nesting (`reporter.ts`, `interpolation.ts`, `bin.ts`)** — **Already fixed**: SARIF 2.1.0 `ruleIndex`/`defaultConfiguration`/`properties`, unknown CLI command exit code `2`, i18next `$t(...)` nesting.

---

### E. Intentionally Unsupported

1. **LinguiJS `.po` Catalogs & Macros** (e.g., `twentyhq/twenty` — 35 `.po` files + `@lingui/react` macros).
2. **Vue SFCs (`.vue`), Svelte (`.svelte`), YAML (`.yml`/`.yaml`), Flutter `.arb`, Android XML, Apple `.strings`**.
3. **Arbitrary Executable `.ts`/`.js` Locale Resource Modules**: Intentionally not evaluated statically or executed at lint time unless safely restricted; documented explicitly in `README.md` (reviewed in Phase 4).

---

## 3. Baseline Priorities for This Iteration

1. **P0 Correctness**: Fix `stripIcuQuotedLiterals()` for `'{{...}}'` / `'{{- ...}}'` / `'{{{...}}}'`; implement & validate `globalInterpolationVars`.
2. **P0 Fixer Performance**: Replace per-key `modify()` loop in `pruneUnusedKeys` with single-parse batch deletion planning (`< 1s` for 500 keys on ~700 KB JSON).
3. **P1 Type-Aware Profiling & Optimization**: Instrument 10 lifecycle phases, evaluate narrower root files + `skipLibCheck`, add program-scoped `WeakMap` expression cache, and verify 0 accuracy loss.
4. **P1 Synthetic & Real-World Validation**: Multi-run benchmarks (`median`, `p95`, `min`, `max`, heap/RSS) and programmatic accuracy tallying across OSS repos (including verifying `cal.com` FP elimination).
5. **P1 Packaging & Release Readiness**: Clean tarball install, browser-safety verification, playground `tsc --noEmit`, updated docs, and all final reports — keeping version at `0.1.2`.

---

## 4. Stabilization Pass Addendum (Starting Commit: `7c4c08f`)

Five remaining release-readiness gaps identified after `7c4c08f` were audited and resolved:

1. **CI Test Execution Flakiness (`vitest.config.ts`, `vitest.perf.config.ts`, `package.json`, `.github/workflows/ci.yml`)** — **Fixed**:
   - Excluded `packages/**/tests/benchmarks/**/*.test.ts` from default `pnpm test`, bounded worker concurrency (`minForks: 1, maxForks: 4`), and added `pnpm test:perf` (`vitest.perf.config.ts`, `fileParallelism: false`) + `pnpm test:all`.
   - Default `pnpm test` (14/14 files, 92/92 tests) and isolated `pnpm test:perf` (1/1 file, 420 ms `< 500 ms`) now both run cleanly and deterministically in CI without deleting or weakening any assertion.
2. **Unsafe CI Auto-Publish Workflow (`.github/workflows/ci.yml`, `.github/workflows/release.yml`)** — **Fixed**:
   - Removed `packages: write` and `npm publish --ignore-scripts || true` from `ci.yml` (`permissions: contents: read` only).
   - Added dedicated tag-triggered `.github/workflows/release.yml` (`v*.*.*`) that validates tag semver against both `packages/core/package.json` and `packages/cli/package.json`, runs full verification, and publishes `i18n-ast-lint` to npm (`NPM_TOKEN`, `--access public --provenance`) and `@zeecoding/i18n-ast-lint` to GitHub Packages (`GITHUB_TOKEN`) in separate jobs without swallowing errors.
3. **TypeScript Project-Reference Option Merging (`packages/cli/src/type-resolver.ts`)** — **Fixed**:
   - Replaced conditional single-program option merging with isolated per-project `ts.Program` instances for referenced projects (preserving each project's `paths`, `baseUrl`, `moduleResolution`, `jsx`, and `.d.ts` files, normalizing Windows paths, and resolving cross-project `.ts` sources without requiring `tsc -b`).
   - Preserved single-tsconfig and root fallback behavior; documented remaining composite pre-built-only `.d.ts` limitation.
4. **Hardcoded `reportGenMs: 0` & Overlapping Profile Timings (`packages/cli/src/type-resolver.ts`, `packages/cli/src/index.ts`)** — **Fixed**:
   - Added `timingMode: "exclusive"`, gated `performance.now()` instrumentation behind `profile: true` (zero overhead when disabled), subtracted `typeQueryMs` from `astScanMs`, added `workspaceDiscoveryMs` and `projectProgramCount`, and measured actual report formatting into `reportGenMs` when `reportFormat` is requested (omitted when not formatting).
5. **Redundant Initial JSON Parse in Fixer (`packages/core/src/locales/flattener.ts`, `packages/core/src/engine/fixer.ts`)** — **Fixed**:
   - Added internal `flattenLocaleWithTree()` helper so `pruneUnusedKeys` reuses the initial `jsonc-parser` AST of the unmodified `rawJson` (while still re-parsing modified output for final JSON validation). Reduced 500-key median latency on the 720 KB fixture from `254.97 ms` to `72.21 ms`.
