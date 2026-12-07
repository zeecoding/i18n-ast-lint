# Engineering Audit — `i18n-ast-lint` (`v0.1.2`, commit `4055e49`)

**Audit Date:** 2026-12-07  
**Baseline Commit:** `4055e49` (`Release v0.1.2 with TypeScript union resolution, sync command, quality diagnostics, and CI reporters`)  
**Workspace Packages:** `@locale-lint/core` (`packages/core`), `i18n-ast-lint` (`packages/cli`), `@locale-lint/playground` (`apps/playground`)

---

## 1. Existing Architecture & Data Flow

### Workspace Responsibilities
- **`packages/core` (`@locale-lint/core`)**: Pure, browser-safe TypeScript AST & JSON analysis engine (`tsconfig.json` has `"types": []`, zero `node:*` imports). Exports `scanSource`, `scanSourceFile`, `LocalTypeResolver`, `ScopeTracker`, `extractFromCallExpression`, `extractFromJsxElement`, `flattenLocale`, `extractInterpolationVars`, `analyzeProject`, `pruneUnusedKeys`, and `syncMissingKeys`.
- **`packages/cli` (`i18n-ast-lint`)**: Node.js CLI (`dist/bin.mjs`) and programmatic SDK (`dist/index.mjs` / `dist/index.cjs`). Bundles `@locale-lint/core` via `tsup` (`noExternal: ["@locale-lint/core"]`). Handles zero-config directory discovery (`fs-walker.ts`), config loading (`config.ts`), Tier B `ts.createProgram` type checking (`type-resolver.ts`), terminal/JSON/GitHub/SARIF formatting (`reporter.ts`), and `check` / `fix` / `sync` orchestration (`index.ts`).
- **`apps/playground` (`@locale-lint/playground`)**: Client-side Next.js 15 interactive AST workbench that lazy-loads `@locale-lint/core` in the browser and visualizes diagnostics and `--fix` diffs.

### End-to-End Pipeline
1. **Discovery (`packages/cli/src/fs-walker.ts`)**: `discoverWorkspaceFiles` globs `{ts,tsx,js,jsx}` under `config.srcDir` (ignoring `node_modules`, `.next`, `dist`, `build`, `coverage`, `*.d.ts`, `*.test.*`, `*.spec.*`) and `**/*.json` under `config.localesDir`, reading each file sequentially and validating JSON via `flattenLocale`.
2. **AST Scanning (`packages/core/src/ast/scanner.ts`)**: Parses source text with `ts.createSourceFile` (or uses `ts.Program`'s `ts.SourceFile` when `--type-aware` is enabled), extracts file directives (`suppressions.ts`), walks AST nodes with `ScopeTracker` (`scope.ts`), and extracts `ExtractedKey[]` via `extractors.ts` and `TypeResolver` (`local-types.ts` or `type-resolver.ts`).
3. **Locale Flattening (`packages/core/src/locales/flattener.ts`)**: Uses `jsonc-parser`'s `parseTree` (with `allowTrailingComma: false, disallowComments: true`) to walk objects and arrays, computing flattened keys, `jsonPath`, 1-indexed `line`/`column`, and sibling `duplicates`.
4. **Diff & Diagnostics (`packages/core/src/engine/diff.ts`)**: `analyzeProject` partitions extracted keys into static keys, dynamic prefixes, and unresolved calls; re-flattens locales; checks `DUPLICATE_KEY`, `EMPTY_VALUE`, `UNUSED_KEY`, `MISSING_KEY`, `INTERPOLATION_MISMATCH`, and `CALLSITE_INTERPOLATION_MISMATCH`.
5. **Pruning / Sync (`packages/core/src/engine/fixer.ts`, `sync.ts`)**: `pruneUnusedKeys` and `syncMissingKeys` apply surgical `jsonc-parser` `modify()` + `applyEdits()` mutations preserving indentation, EOL, and sibling order.
6. **Reporting (`packages/cli/src/reporter.ts`, `bin.ts`)**: Emits `terminal`, `json`, `github`, or `sarif` (2.1.0) reports and sets exit code `0` (clean), `1` (lint failure or blocked fix), or `2` (fatal config/JSON error).

---

## 2. Existing Capabilities

- **Supported Frameworks (Observed in `scope.ts`, `extractors.ts`, and tests)**:
  - `react-i18next` / `i18next`: `useTranslation(ns, { keyPrefix })`, array `[t]` / aliased `{ t: tAuth }` destructuring, `i18n.getFixedT(lng, ns, keyPrefix)`, `i18n.t` / `i18next.t` / `props.t` / `this.props.t` / `ctx.t` / `context.t`, `<Trans i18nKey="..." ns="..." t={t} />`, colon namespace override (`ns:key`), `returnObjects: true`, `context`, and plural suffixes (`_zero`, `_one`, `_two`, `_few`, `_many`, `_other`, `_0`..`_5`, `_ordinal_*`).
  - `next-intl`: `useTranslations(ns)`, `getTranslations({ locale, namespace })`, and member methods `t.rich`, `t.markup`, `t.raw`, `t.has`.
  - `react-intl`: `useIntl()`, `createIntl()`, `{ formatMessage } = useIntl()`, `intl.formatMessage({ id })`, `defineMessages({...})`, `defineMessage({...})`, `<FormattedMessage id="..." />`.
  - Custom hooks/functions via `customHooks` and `customFunctions` config options.
- **Expression & Type Resolution**: Static string/template literals, lexical constants, `as const` object maps, ternaries, `||`/`??`, `+` concatenation, fallback arrays, Tier A `LocalTypeResolver` (same-file literal unions, enums, `as const` arrays, `keyof typeof`, nullable unions, template literal types), and Tier B `--type-aware` (`ts.createProgram` cross-file unions, `paths` aliases, generics).
- **Locale & Fix Tooling**: Format-preserving `fix` and `sync`, `DUPLICATE_KEY`, `EMPTY_VALUE`, `CALLSITE_INTERPOLATION_MISMATCH`, `DYNAMIC_KEY_DETECTED`, `UNRESOLVED_KEY`, inline `i18n-ast-lint-disable-next-line` and `i18n-ast-lint-protect` directives.

---

## 3. Baseline Verification Snapshot

Running `corepack pnpm test`, `corepack pnpm typecheck`, and `corepack pnpm audit:pkg` on commit `4055e49`:
- **Typecheck**: Passed (`@locale-lint/core` and `i18n-ast-lint`).
- **Package Audit**: Passed (`publint` and `@arethetypeswrong/cli` all green for ESM, CJS, node10, node16, bundler).
- **Test Suite**: 11/12 test files passed (53/54 tests). **1 test failed**:
  - `packages/core/tests/benchmarks/performance.test.ts` failed (`782.91ms` vs `< 500ms` threshold) under parallel Vitest execution.

---

## 4. Identified Defects

### Critical Defects

- **D1 — Missing lexical block, catch, loop, switch, and accessor scope boundaries** (`packages/core/src/ast/scanner.ts:29-36`, `scope.ts:30-56`):
  - `isFunctionScopeBoundary` only pushes a scope for `FunctionDeclaration`, `ArrowFunction`, `FunctionExpression`, and `MethodDeclaration`.
  - Inner `{ const { t } = useTranslation("auth"); }` leaks `"auth"` to subsequent sibling statements in the outer block.
  - `ConstructorDeclaration`, `GetAccessorDeclaration`, `SetAccessorDeclaration`, `CatchClause`, `ForStatement`, `ForInStatement`, `ForOfStatement`, `CaseClause`, and `DefaultClause` do not create scope boundaries.
  - `var` declarations inside blocks are not hoisted to the nearest function/module scope.

- **D2 — Variable shadowing and false-positive translation call matching** (`packages/core/src/ast/scope.ts:99-245`, `extractors.ts:566-667`):
  - `matchTranslationCall` unconditionally matches any bare call to `t(...)` or `formatMessage(...)` and any `*.formatMessage(...)` method call (`formatter.formatMessage("Hello")`!).
  - Shadowing declarations (`function calculate(t: number) { return t(10, 20); }`, `const t = (x: number) => x * 2`, `function t() {}`, `import { t } from "unrelated-lib"`, `catch (t) {}`) are never recorded as non-translation bindings. `t(10, 20)` even produces an `UNRESOLVED_KEY` diagnostic that blocks `i18n-ast-lint fix`!

- **D3 — Import aliases and namespace imports are ignored** (`packages/core/src/ast/scope.ts`, `scanner.ts`, `extractors.ts`):
  - `ScopeTracker` never inspects `ts.ImportDeclaration`.
  - Aliased imports such as `import { useTranslation as useT } from "react-i18next"`, `import { useTranslations as useNextT } from "next-intl"`, `import { getTranslations as getT } from "next-intl/server"`, `import { useIntl as useFmt, FormattedMessage as Msg, defineMessages as defMsgs } from "react-intl"`, `import { Trans as I18nTrans } from "react-i18next"`, or `import * as I18n from "react-i18next"` are not recognized.

- **D4 — Flattened-key collisions silently overwrite entries** (`packages/core/src/locales/flattener.ts:131-141`, `engine/diff.ts:185`):
  - Given `{ "auth.login": "Literal key", "auth": { "login": "Nested key" } }`, both paths produce `flatKey = "auth.login"`.
  - `values[flatKey] = strValue` and `entries[flatKey] = entry` silently overwrite the first entry. The overwritten path is invisible to `UNUSED_KEY`, `EMPTY_VALUE`, `INTERPOLATION_MISMATCH`, and `pruneUnusedKeys`, and no collision diagnostic is emitted.

- **D5 — Namespaced locale merging destroys `DUPLICATE_KEY`, file paths, and line/column locations** (`packages/cli/src/fs-walker.ts:148-176`):
  - When multiple namespaced locale files exist (e.g. `public/locales/en/auth.json` and `common.json`), `fs-walker.ts` validates each file via `flattenLocale` (discarding its result!) and then re-parses via `JSON.parse` + `JSON.stringify(mergedRoot, null, 2)`.
  - This silently destroys `duplicates` in namespaced files, causes `DUPLICATE_KEY` to never fire for namespaced layouts, and reports synthetic merged line/column numbers and folder paths instead of the actual file path and line/column.

- **D6 — Empty-head template literal emits bogus `"."` prefix and bypasses `UNRESOLVED_KEY` fix guard** (`packages/core/src/ast/extractors.ts:82-90, 478-501`):
  - For ``t(`${prefix}.title`)`` where `prefix: string` (wide), `template.head.text` is `""`.
  - `resolveTemplateCandidates` returns `{ rawKey: "", isDynamicPrefix: true }` (without `isUnresolved`), and `normalizeDynamicTail("", ".", true)` returns `"."`.
  - Neither `isKeyUsedOrProtected` protects anything useful (`"."` only matches keys starting with `"."`), nor does `runFix` block pruning because `isUnresolved` is falsy! Same bug occurs in `resolvePlusConcatCandidates` when `leadingStatic === ""` or `rawKey` starts with dynamic expression.

- **D7 — Unresolved branches silently dropped in conditional, logical, and array expressions** (`packages/core/src/ast/extractors.ts:307-350`):
  - In `t(cond ? "a" : dynVar)`, `t(dynVar || "a")`, `t(["a", dynVar])`, and `t([...arr, "a"])`, `resolveKeyArgumentCandidates` returns `["a"]` (`length > 0`), so `extractFromCallExpression` never emits `UNRESOLVED_KEY` for `dynVar` / `...arr` and `fix` could prune keys that `dynVar` resolves to at runtime.

- **D8 — `LocalTypeResolver` fabricates non-existent keys for non-literal object properties** (`packages/core/src/ast/local-types.ts:124-130, 708-711`):
  - `indexConstValue` inserts `map.set(propName, propName)` even when the property initializer is NOT a string/numeric literal (intended as a shortcut for `keyof typeof`).
  - However, `resolvePropertyAccessValues` reads that same `constObjects` map for `OBJ.prop`, causing ``t(`errors.${CONFIG.errorCode}`)`` (where `CONFIG = { errorCode: getCode() }`) to falsely resolve to `"errors.errorCode"` instead of falling back to `"errors."`!

### High-Severity Defects

- **D9 — `type-resolver.ts` unwraps `AsExpression` before calling `checker.getTypeAtLocation`** (`packages/cli/src/type-resolver.ts:88-97`):
  - ``t(`status.${x as "open" | "closed"}`)`` unwraps `AsExpression` to `x` (`string`) before querying `TypeChecker`, discarding the type assertion and failing to expand the union.
  - Also lacks `tsconfig.json` `references` fallback and explicit recursion depth guard in `extractFiniteTypeValues`.

- **D10 — Partial scan, malformed TSX, and zero-source-file pruning hazards** (`packages/core/src/ast/scanner.ts`, `packages/cli/src/index.ts:180-263`):
  - `ts.createSourceFile` performs error recovery on malformed TSX without surfacing `parseDiagnostics`. If a syntax error truncates a component, keys below the error are missed and `runFix` could delete live translations.
  - If `workspace.sourceFiles.length === 0` (e.g., misconfigured `--src`), `runFix` treats every key in every locale as unused and deletes 100% of all locale files.
  - `runFix` has no max-deletion threshold, no mass-deletion safety guard, and no backup flag.

- **D11 — `pruneUnusedKeys` array-element deletion shifts sibling indices** (`packages/core/src/engine/fixer.ts:46-53`):
  - Index sorting only checks `a[a.length - 1]` and `b[b.length - 1]`. Deleting nested array item properties like `["faq", 0, "q"]` and `["faq", 1, "q"]` does not sort by the numeric ancestor index descending; if `["faq", 0]` becomes empty and is removed first, `["faq", 1, "q"]` shifts to index `0` or misses.

- **D12 — `keyPrefix` drops `defaultNamespace`, and `keySeparator` is hardcoded to `"."` in multiple places** (`packages/core/src/ast/scope.ts:134, 271`, `extractors.ts:88`, `engine/diff.ts:521`):
  - `useTranslation(undefined, { keyPrefix: "form" })` stores `namespace: "form"`, causing `resolveKeyWithNamespace` to treat `explicitNs ?? hookNamespace ?? defaultNamespace` as `"form"` and drop `defaultNamespace` (e.g. `"translation.form.email"` becomes `"form.email"`).
  - `matchesIgnorePatterns` in `diff.ts:521` hardcodes `pattern + "."`, and `normalizeDynamicTail` in `extractors.ts:88` hardcodes `/[:.]$/`.

- **D13 — Interpolation & ICU parser gaps** (`packages/core/src/locales/interpolation.ts`):
  - Single-brace ICU regex (`/^\{\s*([a-zA-Z0-9_]+)\s*(?:,([\s\S]*))?\}$/`) rejects dotted/hyphenated names (`{user.name}`, `{first-name}`).
  - Double-brace regex (`/\{\{\s*([a-zA-Z0-9_.-]+)...\}\}/`) matches `{{- html}}` as `"-"` + `"html"` or fails on `{{- rawHtml}}`.
  - Unbalanced braces (`"Hello {name"`, `"Hello name}"`) or invalid ICU blocks (plural/select missing `other`, unclosed quote `'{'`) produce zero syntax diagnostics.
  - Rich-text tags (`<link>...</link>`, `<bold/>`) are not extracted or compared across locales.
  - *Dependency evaluation (`@formatjs/icu-messageformat-parser` vs custom parser)*: `@formatjs/icu-messageformat-parser` rejects i18next `{{var}}` double-brace syntax with syntax errors, adds external dependency & bundle weight to browser-safe `@locale-lint/core`, and is unnecessary for extracting placeholders, validating brace balance/`other` branches, and extracting rich-text tags. Enhancing the zero-dependency recursive-descent parser in `interpolation.ts` preserves full i18next + ICU compatibility and zero added bundle weight.

### Medium-Severity Defects

- **D14 — Diagnostics, SARIF, and CLI UX gaps** (`packages/core/src/types.ts`, `packages/cli/src/reporter.ts`, `bin.ts`, `locales/flattener.ts`):
  - Diagnostics lack `suggestion`, `confidence`, and `jsonPath`.
  - `formatSarifReport` omits `ruleIndex`, `defaultConfiguration`, and `properties` on results.
  - `bin.ts:275-281` silently runs `check` when given an unknown subcommand (e.g., `i18n-ast-lint chekc`) instead of failing with exit code 2.
  - `LocaleParseError` records byte `offset` but not `line`/`column` in its error message or properties.

- **D15 — Performance & redundant work** (`packages/cli/src/fs-walker.ts`, `packages/core/src/engine/diff.ts`, `locales/flattener.ts`):
  - `fs-walker.ts` flattens every locale file, discards the result, parses again with `JSON.parse` + `JSON.stringify`, and then `analyzeProject` flattens every locale a third time.
  - `flattener.ts` copies `currentPath` with `[...currentPath, segment]` on every tree node (`O(depth^2)` allocations) and uses recursion (risking stack overflow on deep JSON).
  - `fs-walker.ts` reads files sequentially one-by-one.
  - `diff.ts` scans all `dynamicPrefixes` linearly for every key.

---

## 5. Potential False Positives & False Negatives

### False Positives
1. **Unrelated `t(...)` functions/variables**: `function calculate(t: number) { return t(10, 20); }`, `const t = (n: number) => n + 1`, `import { t } from "typy"` trigger false `MISSING_KEY` or `UNRESOLVED_KEY` (which even blocks `fix`).
2. **Unrelated `.formatMessage(...)` methods**: `formatter.formatMessage("Hello")` or `logger.formatMessage({ id: "foo" })` on non-intl objects are falsely matched.
3. **Block-scoped hook leakage**: `{ const { t } = useTranslation("auth"); t("a"); } t("b");` falsely resolves `t("b")` to `"auth.b"`, emitting false `MISSING_KEY` on `"auth.b"` and false `UNUSED_KEY` on `"b"`.
4. **Fabricated keys from `LocalTypeResolver`**: Non-literal properties in `const CONFIG = { code: fn() }` fabricate `CONFIG.code` -> `"code"`, producing false `MISSING_KEY`.
5. **Reserved i18next options as callsite vars**: Passing `{ defaultValue: "Fallback" }` or `{ lng: "fr" }` when not filtered if not listed in expected vars (currently callsite check only flags missing expected vars, not extra vars, though option keys pollute `providedVars` in diagnostics).

### False Negatives
1. **Aliased i18n imports**: `import { useTranslation as useT } from "react-i18next"` or `import { useTranslations as useNextT } from "next-intl"` completely misses all keys inside that component, causing false `UNUSED_KEY` and unsafe `fix` pruning.
2. **Colliding JSON keys**: `{ "auth.login": "A", "auth": { "login": "B" } }` silently drops `"auth.login": "A"`, missing `UNUSED_KEY`, `EMPTY_VALUE`, and `INTERPOLATION_MISMATCH` on the overwritten entry.
3. **Namespaced `DUPLICATE_KEY`**: Silently lost by `JSON.parse` + `JSON.stringify` in `fs-walker.ts`.
4. **Empty-head template literals & partial unresolved ternaries/arrays**: ``t(`${prefix}.title`)`` and `t(cond ? "a" : dynVar)` fail to emit `UNRESOLVED_KEY`.
5. **ICU syntax errors & rich-text tag mismatches**: Missing `other` plural branch, unclosed braces, and mismatched `<link>` / `<bold>` rich-text tags go undetected.
6. **Dotted ICU placeholders & i18next `{{- html}}`**: Missed or misparsed by `extractInterpolationVars`.

---

## 6. Fix Safety Risks

1. **Silent pruning on partial/broken scans**: Syntax errors in TSX or empty `srcDir` matches (`0` source files) are not blocked by `runFix`.
2. **Empty-head dynamic calls bypass `--force` guard**: ``t(`${ns}.title`)`` has `isUnresolved: undefined` and `key: "."`, allowing `fix` to delete keys used by that template.
3. **Partial unresolved expressions bypass `--force` guard**: `t(cond ? "a" : dynVar)` drops `dynVar` without `UNRESOLVED_KEY`.
4. **Colliding keys deleted by ambiguous string name**: Passing `"auth.login"` instead of exact `jsonPath` deletes only whichever entry won last-write-wins.
5. **Array index shifting**: Deleting multiple nested array paths shifts subsequent numeric indices.
6. **Mass-deletion blast radius**: Misconfigured `--src` or unsupported framework patterns can mark >80% of keys unused and prune them in one `fix` run without a threshold guard or `.bak` backup option.

---

## 7. Performance Risks

1. **Repeated JSON parsing & flattening** (`fs-walker.ts` + `diff.ts`) doubles/triples locale JSON work.
2. **Recursive flattening & path array cloning** (`flattener.ts`) causes `O(depth^2)` array allocations and stack overflow on very deeply nested JSON.
3. **Sequential `await readFile`** (`fs-walker.ts`) slows I/O on large repos (500–5,000+ files).
4. **Unbounded TypeScript `Program` traversal** (`type-resolver.ts`) on huge monorepos if recursive/conditional types are not depth-bounded.

---

## 8. Recommended Priorities

1. **Priority 1 (Critical — Data Safety & Core Correctness)**:
   - Lexical scope boundaries, variable shadowing, import alias tracking, and non-i18n `.formatMessage`/`t` immunity (Phase 1).
   - Flattened-key collision preservation, iterative JSON traversal, and preserving per-file `FlattenedLocale` in `fs-walker.ts` (Phase 2).
   - Safe `fix` guards (partial scan block, zero-source block, empty-head & partial-branch `UNRESOLVED_KEY`, collision-safe `jsonPath` pruning, array index ordering, `--max-deletions` & ratio guard, `--backup`) (Phase 3).
2. **Priority 2 (High — Analysis Depth & Validation)**:
   - Fix `LocalTypeResolver` non-literal key fabrication, `AsExpression` in `type-resolver.ts`, and expand TypeScript type support with depth guards (Phase 4).
   - Upgrade `interpolation.ts` with ICU validation, rich-text tags, dotted ICU vars, and `{{- var}}` (Phase 5).
   - Enrich diagnostics (`suggestion`, `confidence`, `KEY_COLLISION`, `PARSE_ERROR`, `INVALID_ICU_SYNTAX`) and SARIF 2.1.0 compliance (Phase 6).
3. **Priority 3 (Verification, Benchmarking, Performance, Packaging & Docs)**:
   - Comprehensive unit, adversarial, property/fuzz, and E2E tests (Phase 7).
   - Real-world OSS benchmarking & manual accuracy audit (Phase 8).
   - Performance optimization & scale benchmarks up to 5,000 files (Phase 9).
   - Package audits, clean external install verification, documentation, and final reports (Phases 10–12).
