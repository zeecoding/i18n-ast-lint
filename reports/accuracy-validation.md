# Real-World Accuracy Validation Report — `i18n-ast-lint` (`v0.1.2`)

**Validation Date:** 2026-12-07  
**Raw Verification Ledger:** `reports/raw/accuracy-ledger.json` (generated programmatically against cloned OSS source/locale files before temp directory cleanup).  
**Machine-Readable Benchmark Outputs:** `reports/benchmark-results.json`, `reports/raw/*-{baseline,local}.json`.

---

## 1. Benchmark Targets & Commits

| Repository | Commit SHA | Framework / Format | Compatibility |
| :--- | :--- | :--- | :---: |
| `lukevella/rallly` (`apps/web`) | `07231a87625bd99122ee7770b3dbd92f40873974` | `react-i18next` + `i18next-icu` (JSON) | Supported |
| `danny-avila/LibreChat` (`client`) | `7b580c48848bfefd26d5777eb8cd1ca87f8ac9d9` | `react-i18next` + `useLocalize` (JSON) | Supported (via `customHooks`) |
| `calcom/cal.com` | `ae027bb70e694e2d2c44569f398d6cbcee0389b1` | `next-i18next` + `useLocale` (JSON) | Supported (via `customHooks`) |
| `i18next/react-i18next` (`simple`, `multi-ns`) | `46d42fc381ce6737a77a1f0a9d25d1ab2fff7c7b` | `react-i18next` (JSON) | Supported |
| `amannn/next-intl` (`app-router`, `playground`) | `06b969cbf1005e7d3242740f1784ccc5841e2cc6` | `next-intl` (JSON) | Supported |
| `twentyhq/twenty` | `f39913cbaa0fc607d7009e6797be682e3e4f70dd` | `@lingui/react` + `.po` catalogs | **Incompatible** (Lingui `.po` + macros) |

---

## 2. Verification of Previously Confirmed False Positives

### Fix 1: Cal.com `allow_dynamic_booking_tooltip` (`'{{appName}}'`)
- **Source Strings (`cal.com`):**
  - `en/common.json`: `"Group booking links that can be created dynamically by adding multiple usernames with a '+'. example: '{{appName}}/bailey+peer'"`
  - `ar/common.json`: `"روابط الحجز الجماعية التي يمكن إنشاؤها ديناميكيًا عن طريق إضافة أسماء مستخدمين متعددة باستخدام \"+\". مثال: \"{{appName}}/bailey+peer\""`
- **Before (published `0.1.2`):** Reported a false `INTERPOLATION_MISMATCH` (`expected []`, `found [appName]`) because `stripIcuQuotedLiterals` stripped `'{{appName...` as an ICU single-quote escape.
- **After (local build):** `allowDynamicBookingTooltipInterpMismatches: 0`. Moreover, overall `INTERPOLATION_MISMATCH` across `cal.com`'s 44 locales dropped from `190` -> `162` (and in `LibreChat` across 44 locales dropped from `68` -> `36`).

### Fix 2: Cal.com `globalInterpolationVars: ["appName"]`
- **Without `globalInterpolationVars`:** `CALLSITE_INTERPOLATION_MISMATCH` = `4`, including `common.profile_description` (`profile/page.tsx:12`) flagging missing `[appName]`.
- **With `{ "customHooks": ["useLocale"], "globalInterpolationVars": ["appName"] }`:** `CALLSITE_INTERPOLATION_MISMATCH` drops from `4` -> `3`, eliminating the `common.profile_description` false positive while keeping `INTERPOLATION_MISMATCH` enabled across locales.

---

## 3. Sampled Diagnostic Ledger (Verified Directly Against Cloned Source/JSON)

| Repository | Diagnostic Type | Key / Location | Verdict | Evidence |
| :--- | :--- | :--- | :---: | :--- |
| `rallly` | `UNUSED_KEY` (4) | `app.lockTimeZone`, `app.lockTimeZoneAllDayHelp`, `app.lockTimeZoneDisabledHelp`, `app.lockTimeZoneHelp` (`cs/app.json`) | **4 TP** | Present in `cs/app.json`, absent from `en/app.json` and `apps/web/src` |
| `rallly` | `MISSING_KEY` (1) | `app.actionErrorConferencingMissingPermission` (`cs`) | **1 TP** | Present in `en/app.json`, missing in `cs/app.json` |
| `LibreChat` | `INVALID_ICU_SYNTAX` (1) | `translation.com_ui_capabilities_count` (`de`) | **1 TP** | `"count}} Fähigkeit\nother: {{count}} Fähigkeiten"` (missing `{{`) |
| `LibreChat` | `EMPTY_VALUE` (1) | `translation.com_ui_feedback_tag_one` (`lv`) | **1 TP** | Value is `" "` (whitespace-only) |
| `LibreChat` | `MISSING_KEY` (1) | `translation.com_ui_playground_no_messages` (`en`) | **1 TP** | Used in `Orphan.tsx`, absent from `en/translation.json` |
| `LibreChat` | `INTERPOLATION_MISMATCH` (1) | `translation.com_ui_delete_confirm_prompt_version_var` (`ar`) | **1 TP** | `en` has `{{0}}`, `{{1}}`; `ar` dropped `{{1}}` |
| `LibreChat` | `UNRESOLVED_KEY` (2) | `emptyState.key` (`AgentGrid.tsx`), `key as TranslationKeys` (`MessagePartsHostContext.tsx`) | **2 TP** | Genuinely dynamic arguments in `localize(...)` |
| `cal.com` | `EMPTY_VALUE` (1) | `common.paypal_step_4_part_1` (`ja`) | **1 TP** | `ja/common.json` value is `""` |
| `cal.com` | `MISSING_KEY` (1) | `common.connect_calendar` (`en`) | **1 TP** | Referenced in `onboarding/personal/calendar/page.tsx`, absent from `en/common.json` |
| `cal.com` | `DYNAMIC_KEY_DETECTED` (2) | `common.404_the_`, `common.booking_` | **2 TP** | Template prefixes `404_the_${...}`, `booking_${...}` |
| `cal.com` | `INTERPOLATION_MISMATCH` | `common.allow_dynamic_booking_tooltip` | **TN (Fixed)** | Eliminated (`0` mismatches) by `'{{` quote fix |
| `cal.com` | `CALLSITE_INTERPOLATION_MISMATCH` | `common.profile_description` | **FP -> TN** | Suppressed by `globalInterpolationVars: ["appName"]` |
| `cal.com` | `INVALID_ICU_SYNTAX` | `common.meeting_with_user` (`en`) | **1 FP** | Intentional UI template `"{Event type title} between {Organiser} & {Scheduler}"` (`warning` severity) |
| `next-intl-playground` | `MISSING_KEY` (2) | `Index.missing`, `AsyncComponent.unknown` | **2 TP** | Both match intentional `@ts-expect-error` / missing locale entries (baseline FP `"count"` eliminated) |
| `next-intl-playground` | `CALLSITE_INTERPOLATION_MISMATCH` (6) | `ClientCounter.count` (`UseTranslationsTypeTests.tsx:14,16,31,33,41,43`) | **6 TP** | All 6 match TypeScript `@ts-expect-error` callsite tests |
| `react-i18next` (`simple`, `multi-ns`), `next-intl` (`app-router`) | Full clean runs (3) | All files & keys (`4`, `7`, `20`) | **3 TN** | Exit code `0`, `0` diagnostics |

---

## 4. Programmatically Computed Tally (`accuracy-ledger.json`)

Computed directly from `reports/raw/accuracy-ledger.json` (zero manual arithmetic):

- **Total Diagnostic Checks in Ledger:** `29`
  - **True Positives (`TP`):** **`23`** (`rallly`: `5`, `LibreChat`: `6`, `cal.com`: `4`, `next-intl-playground`: `8`)
  - **Clean Full-Project True Negatives (`TN`):** **`3`** (`react-i18next-simple`, `react-i18next-multi-ns`, `next-intl-app-router`)
  - **Fixed False Positives Now Verified Clean:** **`2`**
    1. `cal.com` `common.allow_dynamic_booking_tooltip` (`INTERPOLATION_MISMATCH` fixed globally)
    2. `cal.com` `common.profile_description` (`CALLSITE_INTERPOLATION_MISMATCH` eliminated with `globalInterpolationVars: ["appName"]`)
  - **Remaining False Positives (`FP`):** **`1`** (`cal.com` `common.meeting_with_user` intentional non-ICU placeholder `{Event type title}`, emitted conservatively at `"warning"` severity with `failOn.invalidIcuSyntax: false` default)
  - **False Negatives Found in Sampled Runs (`FN`):** **`0`** (after fixing `createTranslator` and nested/callsite extraction in `next-intl-playground`)
- **Total Diagnostics Emitted Across All 7 Runs:** `195,313`
- **Unverified Diagnostics (Not Extrapolated):** `195,288` (primarily upstream cross-locale missing translation backlogs across 44 locales in `LibreChat` and `cal.com`).

> **Stabilization Pass Note (`7c4c08f` -> working tree):** Diagnostic semantics for JSON locales and AST extraction were preserved unchanged; the only semantic improvement is isolating multiple TypeScript project references into per-project `ts.Program`s under `--type-aware`, preventing cross-project `paths`/`moduleResolution` collisions.
