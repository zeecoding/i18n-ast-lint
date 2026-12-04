export {
  DEFAULT_LINT_CONFIG,
  type Diagnostic,
  type DiagnosticSeverity,
  type DiagnosticType,
  type DuplicateLocaleKey,
  type ExtractedKey,
  type FlattenedLocale,
  type FlattenedLocaleEntry,
  type LintConfig,
  type LintReport,
  type LocaleMap,
  type ResolvedTypeValues,
  type ScanOptions,
  type TypeResolver,
} from "./types.js";

export { inferScriptKind, scanSource, scanSourceFile } from "./ast/scanner.js";
export { LocalTypeResolver } from "./ast/local-types.js";
export {
  ScopeTracker,
  combineNsAndKeyPrefix,
  type ScopeBinding,
  type TranslationFnKind,
} from "./ast/scope.js";
export {
  extractFromCallExpression,
  extractFromJsxElement,
  normalizeScannerOptions,
  resolveKeyWithNamespace,
  type ResolvedScannerOptions,
} from "./ast/extractors.js";

export {
  LocaleParseError,
  flattenLocale,
  hasPluralVariantsInLocale,
  isPluralVariantOfUsedKey,
  stripPluralSuffix,
  type FlattenOptions,
} from "./locales/flattener.js";
export { extractInterpolationVars } from "./locales/interpolation.js";

export {
  analyzeProject,
  matchesIgnorePatterns,
  type AnalyzeMeta,
} from "./engine/diff.js";
export { detectJsonFormatting, pruneUnusedKeys } from "./engine/fixer.js";
export {
  syncMissingKeys,
  type SyncMissingEntry,
  type SyncOptions,
} from "./engine/sync.js";
