# Changelog

## 0.1.2 (2026-12-04)

### Features
- **Dual-Tier TypeScript Union & Enum Resolution:**
  - **Tier A (Default, Zero-Config, Browser-Safe):** `LocalTypeResolver` automatically expands same-file string/numeric literal unions, `enum`s, `const enum`s, `as const` arrays (`(typeof X)[number]`), `keyof typeof` maps, nullable unions, and direct union arguments (`t(statusKey)`) inside ``t(`status.${order.status}`)``—catching dead union keys and missing union variants while safely falling back to prefix protection on wide types (`string`, `any`, `unknown`, or expansions > `maxUnionExpansion`).
  - **Tier B (`--type-aware` / `typeAware: true`):** Full `ts.createProgram` + `ts.TypeChecker` integration in the CLI resolves cross-file imported types, `tsconfig.json` `paths` aliases, generic constraints, and imported `as const` key objects.
- **Format-Preserving `sync` Command (`syncMissingKeys`):** Scaffolds missing keys from the base locale across all target locale JSON files (including creating missing namespaced files like `public/locales/fr/billing.json`), preserving exact indentation, EOL style, sibling order, and literal-dot `jsonPath`s. Supports `--dry-run`, `--placeholder "[TODO] {{value}}"`, and `--copy-base`.
- **CI-Native Reporters (`--format github` & `--format sarif`):** Emits native GitHub Actions PR annotations (`::error`, `::warning`, `::notice`) and SARIF 2.1.0 reports alongside `terminal` and `json`.
- **High-Signal Quality Diagnostics:** Added `DUPLICATE_KEY` (error by default, catches silent JSON overwrites), `EMPTY_VALUE` (warning by default), and `CALLSITE_INTERPOLATION_MISMATCH` (warning by default, detects missing/typoed placeholder arguments in `t(...)` and `formatMessage(...)` with spread/opaque-variable safety guards).
- **Real-World AST Patterns & Inline Directives:** Added binary `+` string concatenation folding/expansion, `returnObjects: true` and `t.raw()` subtree protection, JSON array flattening (`steps.0`, `faq.0.q`), `i18n.getFixedT(lng, ns, keyPrefix)`, `customHooks` / `customFunctions` config options, and inline `// i18n-ast-lint-disable-next-line` + `// i18n-ast-lint-protect prefix.*` directives.

### Fixes
- Unified CLI version reporting (`--version` and report banners) from `packages/cli/package.json` via build-time injection.
- Hardened Windows E2E test cleanup retries and benchmark JIT warmup.

## 0.1.0 (2026-11-24)

### Features
- **TypeScript Compiler AST Engine (`@locale-lint/core`):** Environment-isolated AST scanner (`ts.createSourceFile`) with zero `node:*` imports.
- **Multi-Framework Hook & Component Resolution:**
  - `react-i18next` / `i18next`: `useTranslation('ns', { keyPrefix })`, aliased `{ t: tAuth }`, array destructuring `[t]`, `<Trans i18nKey="..." ns="...">`, colon namespace overrides (`common:save`), plural suffixes (`_zero`, `_one`, `_two`, `_few`, `_many`, `_other`), and `context` variants (`t('friend', { context: 'male' })`).
  - `next-intl`: `useTranslations('Namespace')`, `getTranslations({ locale, namespace })`, and member helpers `t.rich()`, `t.markup()`, `t.raw()`, and `t.has()`.
  - `react-intl` (`FormatJS`): `<FormattedMessage id="...">`, `intl.formatMessage({ id })`, and `defineMessages({...})` / `defineMessage({...})`.
- **Advanced Static Expression Resolution:** Resolves lexical string constants (`const k = 'menu.home'; t(k)`), frozen constant objects (`KEYS.HOME`), ternary expressions (`t(cond ? 'a' : 'b')`), logical fallbacks (`t(a || 'b')`), fallback key arrays (`t(['a', 'b'])`), and dynamic template literal prefixes (``t(`errors.${code}`)``).
- **Unresolved Dynamic Call Safety Guard (`UNRESOLVED_KEY`):** Protects bound hook namespaces automatically when an opaque variable is passed to `t(dynamicVar)`, and blocks unscoped `i18n-ast-lint fix` from pruning unless `--force` is specified.
- **Cross-Locale Interpolation Validator:** Detects placeholder mismatches across `{{var}}` (i18next) and `{var}` / `{count, plural, ...}` (ICU) syntax.
- **Format-Preserving JSON Pruner (`jsonc-parser`):** Surgically removes unused keys and empty parent objects while preserving exact indentation, sibling key order, and keys containing literal dots.
- **CLI & Self-Contained SDK (`i18n-ast-lint`):** Zero-config directory discovery (flat and namespaced `public/locales/<locale>/<ns>.json`), `--ci`, `--json`, `--dry-run`, `--force`, and inlined dual ESM/CJS TypeScript declarations verified by `publint` and `@arethetypeswrong/cli`.
