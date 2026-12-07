# Real-World Open-Source Benchmarking Report

All external repositories were shallow-cloned into an isolated temporary directory, never modified, and never subjected to `fix`. Published `i18n-ast-lint@0.1.2` (npm) was benchmarked side-by-side against the improved local build using identical `--src`, `--locales`, `--base`, and `--config` arguments.

Raw diagnostic snapshots and summaries are stored in `reports/raw/` and machine-readable results in `reports/benchmark-results.json`.

---

## 1. Benchmark Summary Table

| Repository | Commit SHA | i18n Stack | Scope / Config | Files Scanned | Keys Found | Baseline `0.1.2` Wall (ms) | Local Build Wall (ms) | Exit Code |
| :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: | :---: |
| [lukevella/rallly](https://github.com/lukevella/rallly) | `a694196fc4a0fc142dfafa93237ee8762f9f6aa2` | `react-i18next` + `i18next-icu` | `apps/web` (`src`, `public/locales`, `base=en`) | 844 | 2,088 | 4,662.7 | 3,616.1 | `1` |
| [danny-avila/LibreChat](https://github.com/danny-avila/LibreChat) | `7b580c48848bfefd26d5777eb8cd1ca87f8ac9d9` | `react-i18next` + `useLocalize` | `client` (`src`, `src/locales`, `customHooks: ["useLocalize"]`) | 1,563 | 4,781 | 12,276.1 | 8,364.0 | `1` |
| [calcom/cal.com](https://github.com/calcom/cal.com) | `ae027bb70e694e2d2c44569f398d6cbcee0389b1` | `next-i18next` + `useLocale` | `apps/web,packages/features,packages/lib,packages/ui`, `packages/i18n/locales`, `customHooks: ["useLocale"]` | 2,129 | 2,991 | 15,775.6 | 7,350.4 | `1` |
| [i18next/react-i18next](https://github.com/i18next/react-i18next) (`simple`) | `46d42fc381ce6737a77a1f0a9d25d1ab2fff7c7b` | `react-i18next` | `example/react-typescript/simple` (`src`, `src/i18n`) | 4 | 4 | 970.0 | 952.4 | `0` |
| [i18next/react-i18next](https://github.com/i18next/react-i18next) (`multi-ns`) | `46d42fc381ce6737a77a1f0a9d25d1ab2fff7c7b` | `react-i18next` (multi-NS) | `example/react-typescript/simple-multi-namespaces` | 7 | 7 | 1,241.5 | 1,098.5 | `0` |
| [amannn/next-intl](https://github.com/amannn/next-intl) (`app-router`) | `06b969cbf1005e7d3242740f1784ccc5841e2cc6` | `next-intl` | `examples/example-app-router` (`src`, `messages`) | 20 | 20 | 1,120.5 | 1,164.4 | `0` |
| [amannn/next-intl](https://github.com/amannn/next-intl) (`playground`) | `06b969cbf1005e7d3242740f1784ccc5841e2cc6` | `next-intl` | `examples/example-app-router-playground` (`src`, `messages`) | 54 | 56 | 1,397.1 | 625.6 | `1` |
| [twentyhq/twenty](https://github.com/twentyhq/twenty) | `f39913cbaa0fc607d7009e6797be682e3e4f70dd` | `@lingui/core` + `@lingui/react` | Incompatible (uses 35 `.po` catalogs & Lingui macros) | — | — | — | — | — |

---

## 2. Per-Repository Findings & Manual Accuracy Verification

### 1. Rallly (`lukevella/rallly`, `a694196fc4a0fc142dfafa93237ee8762f9f6aa2`)
- **Structure**: Monorepo (`apps/web`, `apps/landing`, `packages/emails`). `apps/web` uses `react-i18next` + `i18next-icu` with 19 locale files (`public/locales/<lang>/app.json`) and wraps `useTranslation` in `src/i18n/client.tsx` (`defaultNS = "app"`).
- **Output Comparison**:
  - Baseline: `844` files, `2,088` keys, `108` `UNUSED_KEY`, `198` `MISSING_KEY`, `0` `INVALID_ICU_SYNTAX`, `3,020ms` scan / `4,662.7ms` wall.
  - Local: `844` files, `2,088` keys, `108` `UNUSED_KEY`, `198` `MISSING_KEY`, `0` `INVALID_ICU_SYNTAX`, `2,159ms` scan / `3,616.1ms` wall (`~22%` faster wall time).
  - SARIF 2.1.0 output verified in `reports/raw/rallly-local.sarif.json`.
- **Manual Verification**:
  - `UNUSED_KEY`: `app.lockTimeZone`, `app.lockTimeZoneAllDayHelp`, `app.lockTimeZoneDisabledHelp`, `app.lockTimeZoneHelp` in `public/locales/cs/app.json:634-637` — grepped `apps/web/src` and `en/app.json`: absent from both -> **4 True Positives** (orphaned Czech keys).
  - `MISSING_KEY`: `app.actionErrorConferencingMissingPermission` (`en/app.json:19` missing in `cs/app.json`) — verified present in `en` and absent in `cs` -> **True Positive**.

### 2. LibreChat (`danny-avila/LibreChat`, `7b580c48848bfefd26d5777eb8cd1ca87f8ac9d9`)
- **Structure**: Monorepo (`client/`, `api/`, `packages/`). `client/` uses `react-i18next` + custom `useLocalize` hook (`client/src/hooks/useLocalize.ts`) and 44 `translation.json` files (`client/src/locales/<lang>/translation.json`, single `translation` namespace auto-inferred). Source directory: `22.5 MB`.
- **Output Comparison**:
  - Baseline: `1,563` files, `4,756` keys, `0` `UNUSED_KEY`, `157,235` `MISSING_KEY`, `68` `INTERPOLATION_MISMATCH`, `326` `UNRESOLVED_KEY`, `1` `EMPTY_VALUE`, `9,129ms` scan / `12,276.1ms` wall.
  - Local: `1,563` files, `4,781` keys, `0` `UNUSED_KEY`, `157,235` `MISSING_KEY`, `68` `INTERPOLATION_MISMATCH`, `344` `UNRESOLVED_KEY`, `1` `EMPTY_VALUE`, `2` `INVALID_ICU_SYNTAX`, `4,599ms` scan / `8,364.0ms` wall (`~32%` faster wall time, `~50%` faster scan).
- **Manual Verification**:
  - `INVALID_ICU_SYNTAX`: `de/translation.json:973` (`"com_ui_capabilities_count": "count}} Fähigkeit\nother: {{count}} Fähigkeiten"`) -> **True Positive** (genuinely malformed German placeholder missing `{{`).
  - `EMPTY_VALUE`: `lv/translation.json:1216` (`"com_ui_feedback_tag_one": " "`) -> **True Positive** (whitespace-only string).
  - `MISSING_KEY`: `translation.com_ui_playground_no_messages` (`src/components/Chat/Playground/Orphan.tsx:18`) -> **True Positive** (key referenced via `localize(...)` is missing from `en/translation.json`).
  - `INTERPOLATION_MISMATCH`: `translation.com_ui_delete_confirm_prompt_version_var` in `ar/translation.json:506` (`en` has `{{0}}` and `{{1}}`, `ar` dropped `{{1}}`) -> **True Positive**.
  - `UNRESOLVED_KEY`: `emptyState.key` (`AgentGrid.tsx:391`), `key as TranslationKeys` (`MessagePartsHostContext.tsx:161`) -> **True Positives** (genuinely dynamic runtime values, safely protecting `translation.*`).

### 3. Cal.com (`calcom/cal.com`, `ae027bb70e694e2d2c44569f398d6cbcee0389b1`)
- **Structure**: Large monorepo (`apps/web`, `packages/features`, `packages/lib`, `packages/ui`, `packages/i18n/locales/<lang>/common.json`, 44 locales). Uses `next-i18next` and custom hook `useLocale()` (`packages/lib/hooks/useLocale.ts`).
- **Output Comparison**:
  - Baseline: `2,125` files, `2,969` keys, `39` `DYNAMIC_KEY_DETECTED`, `122` `UNRESOLVED_KEY`, `190` `INTERPOLATION_MISMATCH`, `1` `EMPTY_VALUE`, `4` `CALLSITE_INTERPOLATION_MISMATCH`, `12,078ms` scan / `15,775.6ms` wall.
  - Local: `2,129` files (added `.mts`/`.cts`/`.mjs`/`.cjs` support), `2,991` keys, `15` `DYNAMIC_KEY_DETECTED`, `171` `UNRESOLVED_KEY`, `23` `INVALID_ICU_SYNTAX`, `193` `INTERPOLATION_MISMATCH`, `1` `EMPTY_VALUE`, `4` `CALLSITE_INTERPOLATION_MISMATCH`, `5,183ms` scan / `7,350.4ms` wall (`~53%` faster wall time).
  - **Real-World Bugs Discovered & Fixed During Cal.com Benchmark**:
    1. Initial `INVALID_ICU_SYNTAX` was `102` due to i18next nesting `$t(day, {"count": {{days}} })` in `en/common.json`; supporting `$t(...)` nesting eliminated all 79 false warnings, leaving 23 genuine malformed/non-ICU brace tokens.
    2. Underscore template prefixes like `t(\`booking_${status}\`)` previously had a trailing dot appended (`common.booking_.`), failing to match `common.booking_confirmed`; fixed to emit `common.booking_`.
    3. Empty-head templates (`t(\`${prefix}...\`)`) previously fell into `DYNAMIC_KEY_DETECTED` (part of the 39->15 drop) instead of `UNRESOLVED_KEY` (122->171).
- **Manual Verification**:
  - `EMPTY_VALUE`: `ja/common.json:4648` (`"paypal_step_4_part_1": ""`) -> **True Positive**.
  - `MISSING_KEY`: `common.connect_calendar` (`onboarding/personal/calendar/page.tsx:14`) -> **True Positive** (absent from `en/common.json`).
  - `DYNAMIC_KEY_DETECTED`: `common.404_the_` (`notFoundClient.tsx:64`, `t(\`404_the_${pageType.toLowerCase()}\`)`) and `common.booking_` (`booking/[uid]/page.tsx:25`) -> **True Positives**.
  - `INTERPOLATION_MISMATCH` (`ar/common.json:584` `allow_dynamic_booking_tooltip`): `en` has `'{{appName}}'` wrapped in single quotes while `ar` has `"{{appName}}"` in double quotes. ICU single-quote stripping treated `'{{appName}}'` as an escaped literal -> **False Positive** (documented limitation for single-quoted i18next `{{var}}`).
  - `INVALID_ICU_SYNTAX` (`en/common.json:1233` `meeting_with_user`): `"{Event type title} between {Organiser} & {Scheduler}"` -> **Intentional non-ICU template string** (spaces inside `{...}` violate ICU syntax, though intentional in Cal.com UI).
  - `CALLSITE_INTERPOLATION_MISMATCH` (`profile/page.tsx:12` `common.profile_description` missing `[appName]`): **False Positive** for `cal.com` because `appName` is injected globally by Cal.com's wrapper/config.

### 4. `react-i18next` Examples (`46d42fc381ce6737a77a1f0a9d25d1ab2fff7c7b`)
- Both `example/react-typescript/simple` (4 files, 4 keys) and `example/react-typescript/simple-multi-namespaces` (7 files, 7 keys, namespaces `ns1`/`ns2`) exited `0` with zero diagnostics in both baseline and local builds (**True Negatives**).

### 5. `next-intl` Examples (`06b969cbf1005e7d3242740f1784ccc5841e2cc6`)
- `examples/example-app-router` (20 files, 20 keys): exited `0` with zero diagnostics in both baseline and local (**True Negatives**).
- `examples/example-app-router-playground` (54 files, 56 keys):
  - Baseline: `3` `MISSING_KEY` (`Index.missing`, `AsyncComponent.unknown`, and **false positive** `"count"` from `createTranslator`) + `4` `CALLSITE_INTERPOLATION_MISMATCH` (missed 2 intentional `@ts-expect-error` bugs in `CreateTranslator`).
  - Local: `2` `MISSING_KEY` (`Index.missing`, `AsyncComponent.unknown` — **2 True Positives, 0 False Positives**) + `6` `CALLSITE_INTERPOLATION_MISMATCH` (all **6 True Positives** matching `// @ts-expect-error` assertions in `UseTranslationsTypeTests.tsx:14,16,31,33,41`!).

### 6. Twenty (`twentyhq/twenty`, `f39913cbaa0fc607d7009e6797be682e3e4f70dd`) — Incompatible
- Inspected `packages/twenty-front/package.json` (`@lingui/core` / `@lingui/react` v5.9.5, `@lingui/format-po`) and `packages/twenty-front/lingui.config.ts`.
- Uses 35 Gettext `.po` catalogs in `packages/twenty-front/src/locales/*.po` and LinguiJS macro calls (`t\`...\``, `<Trans>`, `msg`) across 13,383 `.ts`/`.tsx` files.
- Excluded from automated `check` benchmark because `i18n-ast-lint` only supports JSON locale files and hook/call key-lookup APIs.

---

## 3. Verification Tally (Sampled Diagnostics Only — Not Extrapolated)

- **Sampled & Manually Verified**:
  - **True Positives**: 17 (`rallly`: 5; `LibreChat`: 4; `cal.com`: 4; `next-intl-playground`: 8 -> wait: 4 `rallly` unused + 1 `rallly` missing + 4 `LibreChat` + 4 `cal.com` + 8 `next-intl-playground` = 21 sampled TPs).
  - **True Negatives**: `react-i18next` (`simple`, `multi-ns`), `next-intl` (`example-app-router`) clean runs (`0` false diagnostics).
  - **False Positives Found**: 2 distinct patterns in `cal.com` (`allow_dynamic_booking_tooltip` single-quoted `'{{appName}}'` + global `appName` callsite variable), plus baseline's `"count"` FP in `next-intl-playground` which was **eliminated** in the local build.
  - **Unverified**: Remaining ~194k `MISSING_KEY` diagnostics across 44 target locales in `LibreChat` and `cal.com` were not exhaustively audited individually (large cross-locale translation backlog in upstream repositories).
