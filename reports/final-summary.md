# Final Release Baseline Summary — `i18n-ast-lint` (`v0.1.2`)

**Assessment Date:** 2026-12-07  
**Starting Commit (Stabilization Pass):** `7c4c08f`  
**Package Version:** `0.1.2` (preserved in `packages/core/package.json` and `packages/cli/package.json`, not bumped, not published)

---

## 1. Improvements Implemented

### A. Core Correctness & Performance Baseline (`7b2502b` -> `7c4c08f`)
1. **Single-Quoted i18next Double/Triple-Brace Placeholders (`packages/core/src/locales/interpolation.ts`)**: Fixed `stripIcuQuotedLiterals()` so `'{{appName}}'`, `'{{- html}}'`, and `'{{{rawHtml}}}'` are preserved while keeping ICU `'{name}'` escapes intact (`cal.com` `allow_dynamic_booking_tooltip` mismatch eliminated; `190 -> 162` on `cal.com`, `68 -> 36` on `LibreChat`).
2. **Configurable `globalInterpolationVars?: string[]` (`types.ts`, `diff.ts`, `config.ts`)**: Validated non-empty `string[]` config excluded only from `CALLSITE_INTERPOLATION_MISMATCH` (`cal.com` `profile_description` FP eliminated).
3. **Batch-Oriented `pruneUnusedKeys` (`fixer.ts`)**: Replaced per-key `modify()` loop with single-parse deletion range planning (`26,183.66 ms -> 254.97 ms` for 500 keys on 720 KB JSON).
4. **Type-Aware Caching & Root Narrowing (`type-resolver.ts`)**: Added `skipLibCheck: true` default, narrower root seeding, and program-scoped `WeakMap` caches.

### B. Final Stabilization Pass (Post-`7c4c08f`)
1. **Deterministic CI Test Execution & Benchmark Isolation (`vitest.config.ts`, `vitest.perf.config.ts`, `package.json`, `.github/workflows/ci.yml`)**:
   - Separated correctness testing (`pnpm test`: 14/14 files, 92/92 tests, bounded to `minForks: 1, maxForks: 4`) from strict timing-sensitive performance testing (`pnpm test:perf`: 1/1 file, `420 ms < 500 ms` with `fileParallelism: false`), plus `pnpm test:all`.
2. **Hardened Tag-Gated Release Workflow (`.github/workflows/ci.yml`, `.github/workflows/release.yml`)**:
   - Removed auto-publishing, `packages: write`, and `|| true` from `ci.yml` (`contents: read` only).
   - Added `.github/workflows/release.yml` triggered strictly on `v*.*.*` tags, validating tag version parity with both `packages/core/package.json` and `packages/cli/package.json`, and separating `publish-npm` (`i18n-ast-lint`, `--access public --provenance`) from `publish-github-packages` (`@zeecoding/i18n-ast-lint`) with fail-fast error handling.
3. **Isolated Per-Project TypeScript Project-Reference Programs (`packages/cli/src/type-resolver.ts`)**:
   - Replaced conditional single-program option merging with isolated per-project `ts.Program`s + `WeakMap` caches so multiple referenced projects with conflicting `@/*` `paths`, different `moduleResolution` (`Bundler` vs `Node16`), cross-project imports, and project-specific `.d.ts` files resolve accurately without requiring `tsc -b`.
4. **Accurate Exclusive Type-Aware Profiling (`packages/cli/src/type-resolver.ts`, `packages/cli/src/index.ts`)**:
   - Eliminated hardcoded `reportGenMs: 0`; gated profiling timers behind `profile: true`, made phase timings exclusive (`timingMode: "exclusive"`, subtracting `typeQueryMs` from `astScanMs`), added `workspaceDiscoveryMs` and `projectProgramCount`, and measured actual report formatting when `reportFormat` is requested.
5. **Removed Redundant Initial Fixer Parse (`packages/core/src/locales/flattener.ts`, `packages/core/src/engine/fixer.ts`)**:
   - Added internal `flattenLocaleWithTree()` so `pruneUnusedKeys` reuses the unmodified initial AST (while keeping post-edit `parseTree()` validation). Improved 500-key 720 KB JSON pruning median from `254.97 ms` to **`72.21 ms`** (`362.6x` faster than `0.1.2`) with byte-for-byte identical output.

---

## 2. Final Verification Status

- **`corepack pnpm test`:** **14 / 14 files, 92 / 92 tests passing** (`24.48 s`, 0 flaky).
- **`corepack pnpm test:perf`:** **1 / 1 file, 1 / 1 test passing** (`420 ms < 500 ms`).
- **Build & Typechecks (`core`, `cli`, `@locale-lint/playground`):** Passed with 0 errors.
- **Package Audits (`publint` + `attw`), Browser Safety (`0` Node built-ins), Clean External Tarball Install (`i18n-ast-lint-0.1.2.tgz`):** All passed.

---

## 3. Release Readiness Verdict

**READY** for a stable release tag once maintainers bump package versions (`packages/core/package.json` and `packages/cli/package.json`) and push a matching `vX.Y.Z` tag (nothing published by the agent). All 5 stabilization blockers (CI test contention, unsafe auto-publish with `|| true`, multi-project reference option collisions, hardcoded profiling zero, and redundant fixer JSON parsing) are resolved and verified.
