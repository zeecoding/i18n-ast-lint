# Final Release Baseline Summary — `i18n-ast-lint` (`v0.1.2`)

**Assessment Date:** 2026-12-07  
**Package Version:** `0.1.2` (preserved in `packages/core/package.json` and `packages/cli/package.json`, not bumped, not published, not pushed)

---

## 1. Improvements Implemented in This Milestone

1. **Single-Quoted i18next Double/Triple-Brace Placeholders (`packages/core/src/locales/interpolation.ts`)**:
   - Fixed `stripIcuQuotedLiterals()` so `'` before `{{` or `{{{` (e.g. `'{{appName}}'`, `'{{- html}}'`, `'{{{rawHtml}}}'`) is NOT treated as an ICU single-quote escape, while preserving `'{name}'`, `'}'`, `''`, `\{escaped\}`, and unclosed `'{...` validation.
   - Verified on `cal.com`: eliminated `common.allow_dynamic_booking_tooltip` false `INTERPOLATION_MISMATCH` (`0` remaining) and reduced overall `cal.com` mismatches (`190 -> 162`) and `LibreChat` mismatches (`68 -> 36`).
2. **Configurable `globalInterpolationVars?: string[]` (`packages/core/src/types.ts`, `packages/core/src/engine/diff.ts`, `packages/cli/src/config.ts`)**:
   - Added validated config option (non-empty `string[]`, rejecting invalid shapes with exit code `2`).
   - Excludes configured global variables (and their dot-roots) from `CALLSITE_INTERPOLATION_MISMATCH` while preserving full cross-locale `INTERPOLATION_MISMATCH` verification.
   - Verified on `cal.com`: `globalInterpolationVars: ["appName"]` eliminates the `common.profile_description` callsite false positive (`4 -> 3`).
3. **102.7x Faster Batch-Oriented `pruneUnusedKeys` (`packages/core/src/engine/fixer.ts`)**:
   - Replaced the `O(K * N)` per-key `parseTree()` + `modify()` loop with single-parse AST deletion grouping, upward empty-container cascades, minimal non-overlapping text deletion range planning, single-pass splicing, and post-edit JSON validation.
   - Preserved byte-for-byte identical output across 10/50/100/500-key tests while dropping 500-key median latency on a 720 KB (~9,900 keys) JSON fixture from **26,183.66 ms -> 254.97 ms** (`3.9x` faster than the `< 1s` target).
4. **Type-Aware Phase Profiling, `skipLibCheck`, Root Narrowing & `WeakMap` Caching (`packages/cli/src/type-resolver.ts`, `packages/cli/src/index.ts`)**:
   - Added opt-in 10-phase `TypeAwareProfile` telemetry (`runCheck(..., { profile: true })`).
   - Added `skipLibCheck: true` default (respecting explicit user config), reachable root-file seeding (keeping `.d.ts` files and following imports transitively, reducing monorepo `programSourceFileCount` from 569 to 269 with 25.9% speedup and zero diagnostic divergence), normalized Windows path deduplication, and program-scoped `WeakMap` caches (`99.0–99.8%` cache hit rate).
5. **`diff.ts` Dynamic-Prefix Optimization & Documentation Updates (`packages/core/src/engine/diff.ts`, `README.md`, `packages/cli/README.md`)**:
   - Cached `stripPluralSuffix(key)` lazily outside the `dynamicPrefixes` loop in `isKeyUsedOrProtected`.
   - Documented `globalInterpolationVars`, unsupported `.ts`/`.js` locale resource objects, `--type-aware` limits, and multi-run benchmark methodology.

---

## 2. Final Verification Status

- **Tests (`--no-file-parallelism`)**: **15 / 15 files, 91 / 91 tests passing** (`performance.test.ts` at **388 ms < 500 ms**).
- **Tests (default parallel `corepack pnpm test`)**: **14 / 15 files, 90 / 91 tests passing** (`performance.test.ts` measured `773.83 ms` under parallel Vitest worker CPU contention across E2E child processes; all functional/E2E tests pass).
- **Build & Typechecks (`core`, `cli`, `playground`)**: Passed with 0 errors.
- **Package Audits (`publint` + `attw`), Browser Safety (`@locale-lint/core` `0` Node built-ins), Clean External Tarball Install (`i18n-ast-lint-0.1.2.tgz`)**: All passed.
- **Reports Delivered under `reports/`**:
  - `reports/final-engineering-audit.md`
  - `reports/performance-before-after.md`
  - `reports/accuracy-validation.md`
  - `reports/test-results.md`
  - `reports/benchmark-results.json`
  - `reports/final-summary.md`

---

## 3. Production Readiness Verdict

**Ready for maintainer release tagging/publishing** (versions kept at `0.1.2` per task instructions; no npm publish or `git push` executed). All known high-severity correctness bugs and the 26s large-file fixer bottleneck identified in prior audits are resolved, verified on real-world OSS monorepos (`rallly`, `LibreChat`, `cal.com`, `react-i18next`, `next-intl`), and covered by 91 automated tests. Remaining caveats are clearly documented (`--type-aware` program creation latency on very large tsconfigs, intentional non-ICU `{tokens}` at `"warning"` severity, and non-JSON locale ecosystems such as Lingui `.po` or executable `.ts`/`.js` locale modules).
