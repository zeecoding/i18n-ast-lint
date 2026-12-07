# Implemented Improvements — `i18n-ast-lint`

All changes preserve existing public APIs (`scanSource`, `scanSourceFile`, `analyzeProject`, `flattenLocale`, `pruneUnusedKeys`, `syncMissingKeys`, `extractInterpolationVars`, `FlattenedLocaleEntry`, and CLI exit codes `0`/`1`/`2`) and keep `@locale-lint/core` 100% browser-safe (zero `node:*` imports).

---

## Phase 1 — AST Engine & Scope Resolution

### 1. Lexical Block, Function, Catch, Loop, Switch & `var` Hoisting Scope Boundaries
- **Original Issue**: `scanner.ts` only pushed scope on 4 function kinds (`FunctionDeclaration`, `ArrowFunction`, `FunctionExpression`, `MethodDeclaration`). Inner block-scoped hooks (`{ const { t } = useTranslation("auth"); }`) leaked into outer sibling statements, and `Constructor`, `GetAccessor`, `SetAccessor`, `CatchClause`, `For*Statement`, `CaseClause`, `DefaultClause`, and `var` hoisting were not modeled.
- **Root Cause**: `ScopeTracker` had no notion of block vs function frames, and `scanner.ts` only called `pushScope()` on 4 function AST node kinds.
- **Implementation**:
  - Updated `ScopeFrame` in `packages/core/src/ast/scope.ts` with `isFunctionScope: boolean`, `pushScope(isFunctionScope = true)`, and `hoistToFunctionScope` targeting for `var` and function/class declarations.
  - Updated `packages/core/src/ast/scanner.ts` to push function scopes on `FunctionDeclaration`, `ArrowFunction`, `FunctionExpression`, `MethodDeclaration`, `Constructor`, `GetAccessor`, and `SetAccessor`, and block scopes (`isFunctionScope = false`) on `Block`, `CatchClause`, `ForStatement`, `ForInStatement`, `ForOfStatement`, `CaseClause`, `DefaultClause`, and `ModuleBlock`.
- **Source Files**: `packages/core/src/ast/scope.ts`, `packages/core/src/ast/scanner.ts`.
- **Regression Tests**: `packages/core/tests/unit/scope-and-imports.test.ts` (tests 1–4).

### 2. Variable Shadowing & False-Positive Translation Call Suppression
- **Original Issue**: Unrelated calls such as `function calculate(t: number) { return t(10, 20); }`, local non-i18n `const t = ...`, `catch (t)`, non-i18n imports, and `formatter.formatMessage("Hello")` were falsely treated as translation calls (and `t(10, 20)` emitted `UNRESOLVED_KEY` that blocked `fix`).
- **Root Cause**: `matchTranslationCall` unconditionally matched bare `t(...)` and any `*.formatMessage(...)`, and `ScopeTracker` never recorded shadowed bindings.
- **Implementation**:
  - Added `"shadowed"` to `TranslationFnKind` in `packages/core/src/ast/scope.ts`.
  - Tracked parameter shadowing (clearly non-translation type annotations like `number`, `boolean`, `Date`, etc.), `catch (t)`, `for` loop variables, local `function t()` / `class t`, non-translation variable initializers (`const t = 42`, `const t = (n: number) => n * 2`), and imports from non-i18n npm packages.
  - Restricted `obj.formatMessage(...)` in `packages/core/src/ast/extractors.ts` to scope-bound `intlObject` or known `intl`/`this.intl`/`props.intl`/`ctx.intl`/`context.intl` receivers or known i18n namespace imports.
  - Guarded unbound bare `t(...)` against clearly non-key literal first arguments (`t(10, 20)`).
- **Source Files**: `packages/core/src/ast/scope.ts`, `packages/core/src/ast/extractors.ts`.
- **Regression Tests**: `packages/core/tests/unit/scope-and-imports.test.ts` (test 5).

### 3. Import Aliases & Namespace Imports
- **Original Issue**: Aliased imports (`import { useTranslation as useT } from "react-i18next"`, `useTranslations as useNextT`, `useIntl as useFmt`, `Trans as I18nTrans`, `FormattedMessage as Msg`, `defineMessages as defMsgs`) and namespace imports (`import * as I18n from "react-i18next"`) were ignored.
- **Root Cause**: `ScopeTracker` never inspected `ts.ImportDeclaration`.
- **Implementation**: Added `inspectImportDeclaration`, `resolveCanonicalHookName`, `resolveCanonicalFunctionName`, and `resolveCanonicalJsxTag` in `packages/core/src/ast/scope.ts`, plus local reassignment aliasing (`const translate = t`) and `createTranslator` (`next-intl`).
- **Source Files**: `packages/core/src/ast/scope.ts`, `packages/core/src/ast/extractors.ts`, `packages/core/src/ast/scanner.ts`.
- **Regression Tests**: `packages/core/tests/unit/scope-and-imports.test.ts` (test 6).

### 4. `keyPrefix` + `defaultNamespace`, Empty-Head Templates, Underscore Prefixes, and Partial-Unresolved Branches
- **Original Issue**:
  - `useTranslation(undefined, { keyPrefix: "form" })` dropped `defaultNamespace`.
  - Empty-head templates (``t(`${prefix}.title`)``) emitted bogus `"."` prefix without `isUnresolved: true`, allowing unsafe `fix`.
  - Ternaries/logicals/arrays with one unresolved branch (`t(cond ? "a" : dynVar)`) silently dropped the unresolved branch.
  - Underscore/dash prefixes (`t(\`booking_${status}\`)`) had a spurious `.` appended (`common.booking_.`), failing to match `common.booking_confirmed`.
- **Implementation**: Kept `namespace` and `keyPrefix` separate in `ScopeBinding`, updated `resolveKeyWithNamespace`, fixed `normalizeDynamicTail` to only map trailing `:` to `keySeparator`, emitted `isUnresolved: true` on empty-head templates/`+` concat and unresolved branches, and added JSX multi-candidate extraction (`extractAllFromJsxElement`).
- **Source Files**: `packages/core/src/ast/scope.ts`, `packages/core/src/ast/extractors.ts`.
- **Regression Tests**: `packages/core/tests/unit/scope-and-imports.test.ts` (tests 7–8), `packages/core/tests/unit/patterns-and-suppressions.test.ts` (test 7).

---

## Phase 2 — Locale Parsing & Key Collisions

### 5. Flattened-Key Collisions & Iterative Deep JSON Flattening
- **Original Issue**: `{ "auth.login": "Literal", "auth": { "login": "Nested" } }` silently overwrote the first entry; `flattenLocale` used recursion (stack overflow risk on deep JSON) and `LocaleParseError` omitted line/column numbers.
- **Implementation**:
  - Replaced recursive traversal in `packages/core/src/locales/flattener.ts` with an explicit iterative DFS stack and shared mutable path array.
  - Added `allEntries` (`FlattenedLocaleRecord[]`) and `collisions` (`LocaleKeyCollision[]`) to `FlattenedLocale` while preserving the exact `FlattenedLocaleEntry` shape for backward compatibility.
  - Added `line` and `column` properties and formatted coordinates to `LocaleParseError`.
  - Emitted `KEY_COLLISION` diagnostics in `packages/core/src/engine/diff.ts` and iterated `allEntries` so colliding entries are never dropped from `UNUSED_KEY`, `EMPTY_VALUE`, or `INTERPOLATION_MISMATCH`.
- **Source Files**: `packages/core/src/types.ts`, `packages/core/src/locales/flattener.ts`, `packages/core/src/engine/diff.ts`.
- **Regression Tests**: `packages/core/tests/unit/flattener.test.ts` (tests 2–5).

### 6. Preserving Namespaced `DUPLICATE_KEY` & Real File Locations
- **Original Issue**: `fs-walker.ts` merged namespaced JSON files via `JSON.parse()` + `JSON.stringify()`, silently dropping `DUPLICATE_KEY` diagnostics and replacing real file paths and line numbers with synthetic ones.
- **Implementation**: Added `LocaleFileUnit` to `AnalyzeMeta.localeFileUnits`, stored each file's `FlattenedLocale` in `packages/cli/src/fs-walker.ts`, and normalized units directly in `packages/core/src/engine/diff.ts` with exact per-file paths, line/column numbers, duplicates, and cross-file collisions. Also fixed `matchesIgnorePatterns` to honor custom `keySeparator`.
- **Source Files**: `packages/cli/src/fs-walker.ts`, `packages/core/src/engine/diff.ts`.
- **Regression Tests**: `packages/cli/tests/cli.e2e.test.ts` (namespaced `DUPLICATE_KEY` test).

---

## Phase 3 — Safe Automatic Pruning

### 7. Fixer Array Index Ordering, Collision Protection & CLI Safety Guards
- **Original Issue**: Deleting multiple nested array elements (`faq.0.q`, `faq.1.q`) shifted indices; colliding keys deleted by string name were ambiguous; `runFix` did not block on source syntax parse errors, 0 source files, or mass deletions (`>80%`), and offered no `--backup` or `--max-deletions`.
- **Implementation**:
  - Updated `pruneUnusedKeys` in `packages/core/src/engine/fixer.ts` with `comparePathsForSafeDeletion` (descending numeric order at every path depth), skipping ambiguous string deletions on colliding keys, validating output JSON with `parseTree`, and adding `mightEmptyParent` pre-check.
  - Added `scanSourceDetailed` / `scanSourceFileDetailed` / `extractSourceParseErrors` in `packages/core/src/ast/scanner.ts` and `PARSE_ERROR` emission in `diff.ts`.
  - Updated `runFix`, `config.ts`, `fs-walker.ts` (`resolveUnusedTargetsForLocaleFile`), and `bin.ts` to prune by exact `jsonPath`, block on `PARSE_ERROR` / 0 source files / unscoped `UNRESOLVED_KEY` / `maxDeletions` / `maxDeletionRatio` (default `0.8` when `>= 10` entries), support `--backup` and `--max-deletions`, and print Git recovery guidance.
- **Source Files**: `packages/core/src/engine/fixer.ts`, `packages/core/src/ast/scanner.ts`, `packages/cli/src/index.ts`, `packages/cli/src/bin.ts`, `packages/cli/src/config.ts`, `packages/cli/src/fs-walker.ts`.
- **Regression Tests**: `packages/core/tests/unit/fixer.test.ts` (tests 4–5), `packages/cli/tests/cli.e2e.test.ts` (tests 5–6).

---

## Phase 4 — Type-Aware Analysis

### 8. Eliminating Key Fabrication in `LocalTypeResolver` & Improving `TypeChecker` Integration
- **Original Issue**: `LocalTypeResolver` inserted `map.set(propName, propName)` for non-literal properties in object literals, fabricating fake keys like `"errors.errorCode"` when used in templates; `type-resolver.ts` unwrapped `AsExpression` before `checker.getTypeAtLocation`, discarding inline `as` assertions, and lacked `tsconfig.json` `references` support.
- **Implementation**:
  - Split `constObjects` into `constObjectKeys` (used solely by `keyof typeof`) and `constObjectValues` (real string/numeric literals only, supporting nested objects) in `packages/core/src/ast/local-types.ts`.
  - Added `ElementAccessExpression` (`MAP[status]`), destructured typed bindings, `for..of` over `as const` arrays, recursive multi-level interface inheritance, enclosing generic constraints, utility types (`Readonly`, `Required`, `Partial`, `NonNullable`, `Extract`, `Exclude`), and `MAX_TYPE_DEPTH = 16`.
  - Updated `packages/cli/src/type-resolver.ts` to preserve `AsExpression` / `SatisfiesExpression` when calling `checker.getTypeAtLocation(node)`, added `projectReferences` loading, and added `MAX_TYPE_DEPTH = 16` + conditional/indexed constraint unwrapping.
- **Source Files**: `packages/core/src/ast/local-types.ts`, `packages/cli/src/type-resolver.ts`.
- **Regression Tests**: `packages/core/tests/unit/type-aware.test.ts` (tests 12–14), `packages/cli/tests/type-aware.e2e.test.ts` (test 4).

---

## Phase 5 — Interpolation & ICU Validation

### 9. ICU Syntax Validation, Rich-Text Tags, `{{- var}}` & i18next `$t(...)` Nesting
- **Original Issue**: `interpolation.ts` missed dotted/hyphenated ICU names (`{user.last-name}`), misparsed `{{- html}}` / `{{{raw}}}`, did not detect unbalanced braces or missing `other` clauses, ignored rich-text `<tag>` placeholders, and flagged i18next `$t(day, {"count": {{days}} })` as malformed ICU.
- **Implementation**: Added `analyzeInterpolation` returning `{ vars, richTextTags, syntaxErrors }`, handled `{{- var}}` / `{{{raw}}}` / `$t(...)` nesting / dotted ICU names / missing `other` clauses / unbalanced braces / rich-text XML tags, and wired `INVALID_ICU_SYNTAX` + rich-text tag comparison into `diff.ts`.
- **Source Files**: `packages/core/src/locales/interpolation.ts`, `packages/core/src/engine/diff.ts`, `packages/core/src/index.ts`.
- **Regression Tests**: `packages/core/tests/unit/interpolation.test.ts` (tests 1–2, 4, 6–9).

---

## Phase 6 & Phase 9 — Diagnostics, SARIF 2.1.0, CLI UX & Performance

### 10. Richer Diagnostics, SARIF 2.1.0 Compliance & Performance Optimization
- **Original Issue**: Diagnostics lacked `suggestion`/`confidence`, SARIF lacked `ruleIndex`/`defaultConfiguration`/`properties`, unknown CLI commands silently ran `check`, and `performance.test.ts` failed (`782.9ms` vs `<500ms`).
- **Implementation**:
  - Added `suggestion`, `confidence`, and `jsonPath` to diagnostics in `diff.ts`; updated `reporter.ts` with `KEY_COLLISION`, `PARSE_ERROR`, `INVALID_ICU_SYNTAX`, `ruleIndex`, normalized URIs, and terminal suggestions; rejected unknown CLI commands in `bin.ts` (exit `2`); updated `apps/playground/src/components/DiagnosticsPanel.tsx`.
  - Optimized AST scanning and diffing: `setParentNodes = false` with lazy parent attachment in `local-types.ts`, cached `SK = ts.SyntaxKind` / `forEachChild` + leaf early-return in `scanner.ts`, lazy `ScopeFrame` maps in `scope.ts`, fast `\0`-delimited `pathId` in `flattener.ts`, interpolation cache + empty `ignoreKeys` fast-path in `diff.ts`, concurrent batched `readFile` in `fs-walker.ts`.
- **Source Files**: `packages/core/src/engine/diff.ts`, `packages/cli/src/reporter.ts`, `packages/cli/src/bin.ts`, `apps/playground/src/components/DiagnosticsPanel.tsx`, `packages/core/src/ast/{scanner,scope,local-types}.ts`, `packages/core/src/locales/flattener.ts`, `packages/cli/src/fs-walker.ts`.
- **Regression Tests**: `packages/cli/tests/sarif-and-diagnostics.test.ts`, `packages/core/tests/unit/property-fuzz.test.ts`, `packages/core/tests/benchmarks/performance.test.ts`.
