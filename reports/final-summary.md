# Final Engineering Summary — `i18n-ast-lint`

**Package Version:** `0.1.2` (preserved, not bumped, not published)  
**Assessment Date:** 2026-12-07

---

## 1. What Was Fixed

1. **Lexical Scope & Shadowing Correctness (`packages/core/src/ast/scope.ts`, `scanner.ts`, `extractors.ts`)**:
   - Added block/catch/loop/switch/constructor/accessor scope boundaries and `var` hoisting to function/module scope.
   - Added shadowing detection for non-translation parameters (`t: number`), `catch (t)`, loop variables, local non-translation vars/functions/classes, and imports from unrelated npm packages.
   - Restricted `.formatMessage(...)` matching to scope-bound `intlObject` or known `intl` receivers (eliminating false matches like `formatter.formatMessage("Hello")`).
   - Added import alias & namespace import tracking (`useTranslation as useT`, `useTranslations as useNextT`, `createTranslator`, `useIntl as useFmt`, `Trans as I18nTrans`, `FormattedMessage as Msg`, `defineMessages as defMsgs`).
   - Fixed `keyPrefix` dropping `defaultNamespace`, empty-head templates emitting `"."`, underscore/dash template prefixes (`booking_`) getting a spurious trailing dot, and partial-unresolved ternary/logical/array branches bypassing `UNRESOLVED_KEY`.
2. **Locale Parsing, Collisions & Namespaced File Fidelity (`flattener.ts`, `diff.ts`, `fs-walker.ts`)**:
   - Replaced recursive traversal with iterative DFS (handles 500+ level nested JSON safely) and added `line`/`column` to `LocaleParseError`.
   - Preserved flattened-key collisions (`"auth.login"` vs `{"auth": {"login": ...}}`) in `allEntries` and `collisions` without silent overwriting, and emitted `KEY_COLLISION` diagnostics.
   - Eliminated destructive `JSON.parse` + `JSON.stringify` merging in `fs-walker.ts` via `LocaleFileUnit`, restoring exact per-file paths and line/column numbers for `DUPLICATE_KEY` in namespaced layouts.
3. **Pruning Safety (`fixer.ts`, `packages/cli/src/{index,bin,config}.ts`)**:
   - Fixed nested array index deletion order so deleting multiple array elements never shifts sibling indices.
   - Refused ambiguous string-only deletion on colliding keys while pruning via exact `jsonPath` tuples from CLI `runFix`.
   - Added `PARSE_ERROR` blocking, zero-source-file blocking, `--max-deletions` + 80% mass-deletion ratio guard, `--backup` `.bak` creation, and Git recovery hints.
4. **Type-Aware & Interpolation Analysis (`local-types.ts`, `type-resolver.ts`, `interpolation.ts`)**:
   - Eliminated fake key fabrication in `LocalTypeResolver` for non-literal object properties; added nested const objects, element access, destructuring, `for..of`, multi-level inheritance, utility types, enclosing generic constraints, and `MAX_TYPE_DEPTH = 16`.
   - Fixed `AsExpression` unwrapping in `type-resolver.ts` and added solution-style `tsconfig.json` `references` support.
   - Added `analyzeInterpolation` with ICU syntax validation (`INVALID_ICU_SYNTAX`), missing `other` clause detection, `{{- var}}`/`{{{var}}}`, dotted ICU variables, rich-text `<tag>` checks, and i18next `$t(...)` nesting support.
5. **Diagnostics, Reporters, Performance & Tests**:
   - Added `suggestion`, `confidence`, and `jsonPath` to diagnostics; updated SARIF 2.1.0 with `ruleIndex`, `defaultConfiguration`, and `properties`; rejected unknown CLI subcommands with exit code `2`.
   - Optimized `scanner.ts`, `scope.ts`, `flattener.ts`, `diff.ts`, `fixer.ts`, and `fs-walker.ts` (`performance.test.ts` now passes at `459ms < 500ms` under full parallel Vitest; real-world `cal.com` wall time improved from `15.78s` to `7.35s`).
   - Expanded suite from 54 tests (53 passing, 1 failing) to **85 tests across 15 files (85 passing, 0 failing)** including property-based and bounded fuzz tests.

---

## 2. What Remains Broken or Limited

1. **Single-Quoted i18next `{{var}}` False Positive**: In `cal.com`, strings like `'{{appName}}'` trigger ICU single-quote escape stripping (`'{`), causing `{{appName}}` to be skipped in `en` while extracted in translations that use double quotes (`"{{appName}}"`).
2. **Global Default Interpolation Variables**: `CALLSITE_INTERPOLATION_MISMATCH` assumes all placeholders in a message are passed explicitly at the call site; frameworks/wrappers injecting global variables (like `appName`) produce false positives if `failOn.callsiteInterpolation` is enabled.
3. **Custom Wrapper Hooks Without Config**: Wrapper hooks like `useLocale()` (`cal.com`) or `useLocalize()` (`LibreChat`) require `customHooks` configuration; cross-file custom hook semantics are not inferred automatically.
4. **Large-File `pruneUnusedKeys` Latency**: Pruning 500 keys from a ~700 KB JSON file takes `~10.7s` because `jsonc-parser` `modify()` re-parses the document per deletion.
5. **Unsupported Ecosystems**: LinguiJS (`.po` catalogs & macros, e.g., `twentyhq/twenty`), Vue SFCs, Svelte, YAML, and `.arb` files are not supported.

---

## 3. Production Readiness & Experimental Matrix

- **Production-Ready**:
  - Core AST `check` for `react-i18next`, `i18next`, `next-intl`, and `react-intl` in JS/TS/JSX/TSX projects with JSON locales.
  - Format-preserving `sync` and guarded `fix` (with `--dry-run`, `--backup`, `--max-deletions`, and Git history).
  - Reporters (`terminal`, `json`, `github`, `sarif` 2.1.0) and `@locale-lint/core` browser bundle.
- **Experimental / Partial**:
  - `--type-aware` cross-file `ts.createProgram` expansion (works on monorepo `paths` and `references`, ~2.6–3.2s on 100–500 files, still bounded by `maxUnionExpansion` and lacks full control-flow narrowing).
  - `INVALID_ICU_SYNTAX` and `CALLSITE_INTERPOLATION_MISMATCH` (kept at `"warning"` severity by default due to intentional non-ICU `{tokens}` and global interpolation variables in real-world codebases).

---

## 4. Release Readiness Verdict

**Ready for a patch/minor npm release** (once maintainers choose the target version bump) with the following caveats clearly documented in `README.md`:
- All 85 tests, TypeScript checks (core, CLI, playground), `publint`, `attw`, browser-safety checks, and clean external tarball install pass.
- No breaking public API changes were introduced.

---

## 5. Recommended Next Priorities

1. **Fix `stripIcuQuotedLiterals` for `{{doubleBrace}}`** (`interpolation.ts`): Only treat `'{` as an ICU escape when NOT followed by another `{` (`'{{...}}'`) to eliminate the `cal.com` single-quoted `{{appName}}` false positive.
2. **Add `globalInterpolationVars?: string[]` config option**: Allow projects like `cal.com` to declare globally injected variables (e.g. `["appName"]`) so `CALLSITE_INTERPOLATION_MISMATCH` stays high-signal.
3. **Batch `jsonc-parser` `modify()` edits in `pruneUnusedKeys`**: Compute non-overlapping text edits or batch removals to bring 500-key pruning from `~10.7s` down to sub-second.
4. **Support `i18next` key-value `.ts` / `.js` resource exports** (read-only `check` support) for projects not storing raw `.json` files.
