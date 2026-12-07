export {
  DEFAULT_LINT_CONFIG,
  type Diagnostic,
  type DiagnosticConfidence,
  type DiagnosticSeverity,
  type DiagnosticType,
  type DuplicateLocaleKey,
  type ExtractedKey,
  type FlattenedLocale,
  type FlattenedLocaleEntry,
  type FlattenedLocaleRecord,
  type LintConfig,
  type LintReport,
  type LocaleKeyCollision,
  type LocaleMap,
  type ResolvedTypeValues,
  type ScanOptions,
  type SourceParseError,
  type TypeResolver,
} from "./types.js";

export {
  extractSourceParseErrors,
  inferScriptKind,
  scanSource,
  scanSourceDetailed,
  scanSourceFile,
  scanSourceFileDetailed,
  type DetailedScanResult,
} from "./ast/scanner.js";
export { LocalTypeResolver } from "./ast/local-types.js";
export {
  ScopeTracker,
  combineNsAndKeyPrefix,
  type ScopeBinding,
  type TranslationFnKind,
} from "./ast/scope.js";
export {
  extractAllFromJsxElement,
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
export {
  analyzeInterpolation,
  extractInterpolationVars,
  type InterpolationAnalysis,
} from "./locales/interpolation.js";

export {
  analyzeProject,
  matchesIgnorePatterns,
  type AnalyzeMeta,
  type LocaleFileUnit,
} from "./engine/diff.js";
export { detectJsonFormatting, pruneUnusedKeys } from "./engine/fixer.js";
export {
  syncMissingKeys,
  type SyncMissingEntry,
  type SyncOptions,
} from "./engine/sync.js";
