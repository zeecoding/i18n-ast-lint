# `i18n-ast-lint`

[![npm version](https://img.shields.io/npm/v/i18n-ast-lint.svg)](https://www.npmjs.com/package/i18n-ast-lint)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Interactive Playground](https://img.shields.io/badge/Playground-Try%20Live%20in%20Browser-10B981)](https://i18n-ast-lint-zeta.vercel.app/)

**Zero-config TypeScript AST i18n linter and format-preserving JSON dead-key pruner for `react-i18next`, `next-intl`, and `react-intl`.**

[**Try the Live Interactive AST Workbench →**](https://i18n-ast-lint-zeta.vercel.app/)

`i18n-ast-lint` parses `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, and `.cjs` files with the official TypeScript Compiler AST (`ts.createSourceFile` or optional `ts.createProgram` with `--type-aware`) and edits JSON locale files surgically with `jsonc-parser`. It catches unused translation keys, missing locale entries, key collisions, duplicate JSON properties, empty values, invalid ICU syntax, and `{variable}` / `{{variable}}` / `<tag>` interpolation mismatches—and blocks automatic pruning whenever static analysis is incomplete or unsafe.

---

## Installation & Quickstart

```bash
# Run directly without installing
npx i18n-ast-lint check

# Or install as a dev dependency
npm install -D i18n-ast-lint
pnpm add -D i18n-ast-lint
yarn add -D i18n-ast-lint
bun add -D i18n-ast-lint
```

---

## Supported Framework Matrix

| Framework / Ecosystem | Status | Locale Format | Notes |
| :--- | :--- | :--- | :--- |
| **`react-i18next` / `i18next` / `next-i18next`** | **Fully supported** | Flat & namespaced JSON | Hooks (`useTranslation`, `getFixedT`), `<Trans>`, plurals, `context`, `returnObjects`, `keyPrefix`, `$t(...)` nesting |
| **`next-intl`** | **Fully supported** | Nested JSON (`messages/*.json`) | `useTranslations`, `getTranslations`, `createTranslator`, `t.rich`, `t.markup`, `t.raw`, `t.has` |
| **`react-intl` (`FormatJS`)** | **Fully supported** | Flat & nested JSON | `useIntl`, `createIntl`, `formatMessage`, `<FormattedMessage>`, `defineMessages`, `defineMessage` |
| **Custom wrapper hooks & functions** | **Partially supported** | JSON | Supported via `customHooks` / `customFunctions` config; wrappers with non-standard signature shapes require manual review |
| **Cross-file TypeScript union expansion (`--type-aware`)** | **Partially supported** | JSON | Uses `ts.createProgram`; supports `paths` aliases, generics, solution-style `references`; bounded by `maxUnionExpansion` |
| **LinguiJS (`.po` catalogs & macros)** | **Not supported** | `.po` / compiled TS | Uses Gettext `.po` catalogs and Babel/SWC macros rather than JSON + hook/call key lookups |
| **TypeScript / JS locale resource modules** | **Not supported** | `.ts` / `.js` objects | Locale catalogs must be JSON; arbitrary JS/TS objects are intentionally not executed or evaluated |
| **Vue I18n (`.vue` SFC) / Svelte / YAML / `.arb`** | **Not supported** | `.vue`, `.yaml`, `.arb` | Only JS/TS/JSX/TSX source files and JSON locale files are supported |

---

## Supported Translation API Matrix

| Pattern | Status | Example |
| :--- | :--- | :--- |
| `useTranslation(ns, { keyPrefix })` (`{ t }`, `{ t: alias }`, `[t]`) | **Fully supported** | `const { t: tAuth } = useTranslation("auth", { keyPrefix: "form" })` |
| Imported aliases & namespace imports | **Fully supported** | `import { useTranslation as useT } from "react-i18next"` |
| `i18n.t`, `i18next.t`, `props.t`, `this.props.t`, `i18n.getFixedT` | **Fully supported** | `i18n.getFixedT("en", "auth", "form")` |
| `<Trans i18nKey="..." ns="..." t={t} />` | **Fully supported** | Multi-line JSX attributes & dynamic expressions |
| `useTranslations`, `getTranslations`, `createTranslator` (`next-intl`) | **Fully supported** | `await getTranslations({ locale: "en", namespace: "Hero" })` |
| `t.rich`, `t.markup`, `t.raw`, `t.has` (`next-intl`) | **Fully supported** | `t.rich("intro", { b: ... })` |
| `useIntl`, `createIntl`, `formatMessage`, `defineMessages`, `<FormattedMessage>` | **Fully supported** | `intl.formatMessage({ id: "welcome" }, { name })` |
| Lexical constants, `as const` objects, ternaries, `||`/`??`, `+`, fallback arrays | **Fully supported** | `t(isAdmin ? "role.admin" : "role.user")` |
| Same-file TS unions, enums, `(typeof X)[number]`, `keyof typeof` | **Fully supported** | ``t(`status.${order.status}`)`` |
| Cross-file unions, `paths` aliases, generics, `references` (`--type-aware`) | **Partially supported** | Requires valid `tsconfig.json` and `--type-aware` |
| Unscoped runtime key functions (`t(computeKey())`) | **Experimental / Guarded** | Emits `UNRESOLVED_KEY` and blocks `fix` unless `--force` |

---

## CLI Commands & Options

```bash
# 1. Default check (auto-detects src and locales directories)
npx i18n-ast-lint check

# 2. CI gate mode (no ANSI colors; exits 1 on errors or warnings)
npx i18n-ast-lint check --ci

# 3. Machine-readable outputs (JSON, GitHub PR annotations, SARIF 2.1.0)
npx i18n-ast-lint check --json
npx i18n-ast-lint check --format github
npx i18n-ast-lint check --format sarif

# 4. Custom paths, base locale, and config file
npx i18n-ast-lint check --locales public/locales --src apps/web/src,packages/ui/src --base en
npx i18n-ast-lint check --config ./i18n-ast-lint.config.json

# 5. Cross-file TypeScript TypeChecker mode
npx i18n-ast-lint check --type-aware --tsconfig ./tsconfig.json

# 6. Format-preserving sync (scaffold missing target keys)
npx i18n-ast-lint sync --dry-run
npx i18n-ast-lint sync --placeholder "[TODO] {{value}}"
npx i18n-ast-lint sync --copy-base

# 7. Safe format-preserving pruning
npx i18n-ast-lint fix --dry-run
npx i18n-ast-lint fix --backup
npx i18n-ast-lint fix --max-deletions 50
npx i18n-ast-lint fix --force
```

### Options

| Flag | Description |
| :--- | :--- |
| `--ci` | Disables ANSI colors and exits `1` on any `error` or `warning` diagnostic. |
| `--format <type>` | Output format for `check`: `terminal` (default), `json`, `github`, or `sarif` (SARIF 2.1.0). |
| `--json` | Alias for `--format json` (also supported on `fix` and `sync`). |
| `--type-aware` | Enables full TypeScript `TypeChecker` (`ts.createProgram`) for cross-file unions, `paths` aliases, generics, and `references`. |
| `--tsconfig <path>` | Explicit `tsconfig.json` path used with `--type-aware`. |
| `--dry-run` | Preview changes for `fix` or `sync` without writing to disk. |
| `--backup` | Used with `fix` to write `<file>.bak` backups before modifying locale JSON files. |
| `--max-deletions <n>` | Used with `fix` to abort if planned deletions exceed `n` keys. |
| `--force` | Used with `fix` to override `UNRESOLVED_KEY`, parse-error, zero-source, or threshold safety blocks. |
| `--placeholder <tpl>` | Used with `sync` to insert custom placeholder text (supports `{{value}}`). |
| `--copy-base` | Used with `sync` to copy the base locale string verbatim into missing target keys. |
| `--config <path>` | Explicit path to `i18n-ast-lint.config.json`, `.mjs`, or `.js`. |
| `--locales <dir>` | Override auto-detected locales directory. |
| `--src <dirs>` | Comma-separated source directories to scan. |
| `--base <locale>` | Base locale code (default: auto-inferred or `"en"`). |

### Exit Codes

| Code | Meaning |
| :--- | :--- |
| `0` | Clean — zero error diagnostics (or `fix`/`sync` completed cleanly). |
| `1` | Lint failure — error diagnostics found (`--ci` also fails on warnings), or `fix` aborted by a safety guard. |
| `2` | Fatal error — invalid JSON in a locale file, missing directory, invalid/missing config, unknown CLI subcommand, or missing explicit `--tsconfig`. |

---

## Configuration Reference

Create `i18n-ast-lint.config.json` or `i18n-ast-lint.config.mjs`:

```json
{
  "baseLocale": "en",
  "localesDir": "public/locales",
  "srcDir": ["src", "app"],
  "namespaceSeparator": ":",
  "keySeparator": ".",
  "typeAware": false,
  "maxUnionExpansion": 64,
  "maxDeletions": 100,
  "maxDeletionRatio": 0.8,
  "customHooks": ["useAppTranslation"],
  "customFunctions": ["translate"],
  "globalInterpolationVars": ["appName"],
  "ignoreKeys": ["legacy.keep_*", "meta.version"],
  "failOn": {
    "unused": true,
    "missing": true,
    "interpolationMismatch": true,
    "duplicateKey": true,
    "keyCollision": true,
    "parseError": true,
    "emptyValue": false,
    "callsiteInterpolation": false,
    "invalidIcuSyntax": false
  }
}
```

---

## Diagnostics Reference

| Code | Default Severity | Meaning |
| :--- | :--- | :--- |
| `MISSING_KEY` | `error` | Key referenced in source is missing in `baseLocale`, or key in `baseLocale` is missing in a target locale. |
| `UNUSED_KEY` | `error` | Key in a locale file has no static reference, dynamic prefix match, plural link, or `ignoreKeys` match. |
| `INTERPOLATION_MISMATCH` | `error` | Target locale placeholders (`{{var}}`, `{var}`, or `<tag>`) differ from `baseLocale`. |
| `DUPLICATE_KEY` | `error` | Duplicate sibling property in a locale JSON file silently overwrites an earlier entry. |
| `KEY_COLLISION` | `error` | Distinct JSON paths (e.g. `{"auth.login": ...}` and `{"auth": {"login": ...}}`) map to the same flattened key. |
| `PARSE_ERROR` | `error` | TypeScript/JavaScript parser encountered syntax errors in a source file (blocks unsafe `fix`). |
| `CALLSITE_INTERPOLATION_MISMATCH` | `warning` | Static `t(...)` or `formatMessage(...)` call omits placeholder(s) expected by `baseLocale`. |
| `EMPTY_VALUE` | `warning` | Locale key value is empty (`""`) or whitespace-only. |
| `INVALID_ICU_SYNTAX` | `warning` | Unbalanced braces, empty `{}`, unclosed quote escape, or `plural`/`select`/`selectordinal` missing `other` clause. |
| `UNRESOLVED_KEY` | `warning` | Dynamic `t(expr)` could not be statically resolved (protects scoped namespace or blocks unscoped `fix`). |
| `DYNAMIC_KEY_DETECTED` | `info` | Dynamic template or concatenated key prefix detected and protected from pruning. |

---

## Safety Architecture & Known Limitations

### Safety Guarantees (`fix`)
Automatic pruning (`i18n-ast-lint fix`) refuses to delete any keys unless `--force` is passed if:
1. **Any source file has syntax parse errors (`PARSE_ERROR`)** or **0 source files are discovered** (protects against partial scans).
2. **Any unscoped `UNRESOLVED_KEY` call exists** (including empty-head templates like ``t(`${prefix}.title`)`` or unresolved ternary/logical/array branches).
3. **Planned deletions exceed `maxDeletions` or `maxDeletionRatio`** (defaults to blocking if `> 80%` of keys would be deleted in locales with `>= 10` total entries).
4. **Flattened-key collisions exist when deleting by string name** — `pruneUnusedKeys` skips ambiguous string deletions and CLI `runFix` prunes using exact `jsonPath` tuples.

### Known Limitations
- **Unannotated wrapper hooks**: Custom wrapper hooks not configured in `customHooks` or `customFunctions` are not recognized unless they return a bound `t` from `useTranslation`/`useTranslations`.
- **Global default interpolation variables**: Use `"globalInterpolationVars": ["appName"]` in config to exempt globally injected variables from `CALLSITE_INTERPOLATION_MISMATCH` without weakening cross-locale `INTERPOLATION_MISMATCH` checks.
- **Non-JSON locale ecosystems**: Lingui `.po` catalogs, TypeScript/JavaScript key-value locale resource exports (`.ts`/`.js`), `.yaml`, `.arb`, and `.vue` / `.svelte` SFC templates are intentionally unsupported.
- **Intentional non-ICU `{tokens}`**: Messages containing spaces inside single braces (e.g., `"{Event type title}"`) emit `"warning"`-level `INVALID_ICU_SYNTAX` diagnostics; keep `failOn.invalidIcuSyntax: false` (the default) if your project uses that convention.
- **TypeScript project references (`--type-aware`)**: Solution-style `tsconfig.json` `references` are compiled as isolated per-project `ts.Program` instances so conflicting `paths`, `baseUrl`, `moduleResolution`, and `.d.ts` files do not collide; composite projects that expose only built `.d.ts` outputs (without source files on disk) still require `tsc -b` first.
- **Performance test isolation**: `pnpm test` runs all correctness, unit, regression, fuzz, and E2E suites deterministically; `pnpm test:perf` runs the strict 500-file `< 500ms` benchmark test in isolation (`vitest.perf.config.ts`).

---

## Measured Performance & Real-World Benchmarks

**Test Machine & Methodology:** Node `v22.23.2` on Windows x64 (12th Gen Intel Core i5-1245U, 12 logical cores, 15.83 GB RAM). All synthetic metrics report 5-run medians (after warmup) against built `@locale-lint/core` and `i18n-ast-lint`. Real-world repositories were shallow-cloned (`--depth 1`) and analyzed read-only (`check --json`) comparing published `i18n-ast-lint@0.1.2` vs the local build with identical flags.

### Synthetic Scale Benchmarks (5-Run Medians)

| Workload | Scope | Median (ms) | p95 (ms) | Heap / Notes |
| :--- | :--- | ---: | ---: | :--- |
| **Core `scan + diff` (100 files)** | 300 keys | 34.7 | 46.2 | 37.2 MB heap |
| **Core `scan + diff` (500 files)** | 1,500 keys | 100.1 | 120.6 | 49.4 MB heap |
| **Core `scan + diff` (1,000 files)** | 3,000 keys | 695.2 | 746.0 | 76.1 MB heap |
| **Core `scan + diff` (5,000 files)** | 15,000 keys | 3,856.5 | 4,367.5 | 172.3 MB heap |
| **`pruneUnusedKeys` (500 keys)** | 720 KB JSON (9,900 keys) | **255.0** | 379.8 | **102.7x faster** than `0.1.2` baseline (26,183.7 ms) |
| **`syncMissingKeys` (500 keys)** | 10 namespaces | 200.4 | 211.2 | Format-preserving scaffold |
| **`--type-aware` (100 files)** | `ts.createProgram` | 1,314.5 | 1,357.2 | Narrowed roots + `WeakMap` cache (99 hits / 100 queries) |
| **`--type-aware` (500 files)** | `ts.createProgram` | 1,821.1 | 1,966.7 | Narrowed roots + `WeakMap` cache (499 hits / 500 queries) |

### Real-World Open-Source Fixtures (`check --json`, Published `0.1.2` vs Local Build)

| Repository | Library | Files | Keys | Baseline `0.1.2` | Local Build |
| :--- | :--- | ---: | ---: | ---: | ---: |
| `lukevella/rallly` (`apps/web`) | `react-i18next` + `i18next-icu` | 844 | 2,088 | 14,634 ms | **11,100 ms** |
| `danny-avila/LibreChat` (`client`) | `react-i18next` + `useLocalize` | 1,563 | 4,781 | 28,922 ms | **21,979 ms** |
| `calcom/cal.com` (monorepo) | `next-i18next` + `useLocale` | 2,129 | 2,991 | 31,802 ms | **24,713 ms** |
| `i18next/react-i18next` (TS examples) | `react-i18next` | 4–7 | 4–7 | 3,012–3,236 ms | 3,304–3,540 ms |
| `amannn/next-intl` (`example-app-router`) | `next-intl` | 20 | 20 | 3,383 ms | **3,343 ms** |
| `amannn/next-intl` (`playground`) | `next-intl` | 54 | 56 | 3,676 ms | 3,890 ms |
| `twentyhq/twenty` | `@lingui/react` (`.po`) | — | — | Incompatible (`.po` catalogs) | Incompatible (`.po` catalogs) |

See [reports/performance-before-after.md](./reports/performance-before-after.md) and [reports/accuracy-validation.md](./reports/accuracy-validation.md) for commit SHAs, programmatic accuracy tallies, and phase-level profiling.

---

## Programmatic TypeScript SDK

```ts
import { scanSource, analyzeProject, pruneUnusedKeys } from "i18n-ast-lint";

const extracted = scanSource(tsxCode, "src/App.tsx");
const report = analyzeProject(extracted, {
  en: enRawJson,
  fr: frRawJson,
});

if (report.summary.unusedCount > 0 && !report.summary.unresolvedCount) {
  const unusedPaths = report.diagnostics
    .filter((d) => d.type === "UNUSED_KEY" && d.locale === "en")
    .map((d) => d.jsonPath ?? d.key);
  const prunedEnJson = pruneUnusedKeys(enRawJson, unusedPaths);
}
```

---

## Contributing & Release Workflow

```bash
corepack pnpm install
corepack pnpm build
corepack pnpm typecheck
corepack pnpm test        # Correctness, unit, regression, fuzz, and CLI E2E suites
corepack pnpm test:perf   # Isolated 500-file < 500ms performance threshold test
corepack pnpm audit:pkg   # publint + @arethetypeswrong/cli
```

- **CI (`.github/workflows/ci.yml`)**: Runs on pushes and pull requests to `main` with read-only permissions (`contents: read`). Never publishes packages.
- **Releases (`.github/workflows/release.yml`)**: Triggered explicitly by semantic version tags (`v*.*.*`). Validates that the tag matches both `packages/core/package.json` and `packages/cli/package.json`, runs the full verification suite, and publishes `i18n-ast-lint` to npm (`NPM_TOKEN`) and `@zeecoding/i18n-ast-lint` to GitHub Packages (`GITHUB_TOKEN`) in separate jobs without swallowing publish errors.

## License

[MIT](./LICENSE)
