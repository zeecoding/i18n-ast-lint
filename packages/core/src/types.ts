import type ts from "typescript";

export interface ResolvedTypeValues {
  kind: "finite" | "wide";
  values?: string[];
  reason?: string;
  isExternalType?: boolean;
}

export interface TypeResolver {
  resolveExpressionValues(
    node: ts.Expression,
    sourceFile: ts.SourceFile
  ): ResolvedTypeValues;
}

export interface LintConfig {
  baseLocale: string;                 // e.g., "en"
  localesDir: string;                 // Auto-detected or user-defined
  srcDir: string[];                   // e.g., ["src", "app"]
  namespaceSeparator: ":" | ".";      // Default: ":"
  keySeparator: string;               // Default: "."
  ignoreKeys: string[];               // Prefix/glob patterns to ignore
  typeAware?: boolean;                // Opt-in Tier B full ts.Program TypeChecker
  tsconfigPath?: string;              // Optional path to tsconfig.json
  maxUnionExpansion?: number;         // Max Cartesian union expansion size (default: 64)
  customHooks?: string[];             // Custom translation hooks (e.g. ["useAppTranslation"])
  customFunctions?: string[];         // Custom translation call names (e.g. ["translate"])
  failOn: {
    unused: boolean;                  // Default: true
    missing: boolean;                 // Default: true
    interpolationMismatch: boolean;   // Default: true
    emptyValue?: boolean;             // Default: false
    duplicateKey?: boolean;           // Default: true
    callsiteInterpolation?: boolean;  // Default: false
  };
}

export const DEFAULT_LINT_CONFIG: LintConfig = {
  baseLocale: "en",
  localesDir: "locales",
  srcDir: ["src"],
  namespaceSeparator: ":",
  keySeparator: ".",
  ignoreKeys: [],
  typeAware: false,
  maxUnionExpansion: 64,
  customHooks: [],
  customFunctions: [],
  failOn: {
    unused: true,
    missing: true,
    interpolationMismatch: true,
    emptyValue: false,
    duplicateKey: true,
    callsiteInterpolation: false,
  },
};

export interface ScanOptions {
  namespaceSeparator?: ":" | ".";
  keySeparator?: string;
  defaultNamespace?: string;
  typeResolver?: TypeResolver;
  maxUnionExpansion?: number;
  customHooks?: string[];
  customFunctions?: string[];
}

export interface ExtractedKey {
  key: string;                        // Fully resolved key (namespace + key)
  rawKey: string;                     // Raw literal written in source
  isDynamicPrefix: boolean;           // True for template literals like `errors.${code}`
  isUnresolved?: boolean;             // True when a t(expr) call could not be statically resolved
  resolvedFromUnion?: boolean;        // True when expanded from a finite TS union/enum
  fallbackReason?: string;            // Explanation when dynamic expansion fell back to prefix
  fallbackExternalType?: boolean;     // True when fallback was caused by an imported/external type
  isSubtreeRef?: boolean;             // True for returnObjects: true / t.raw(...)
  providedVars?: string[] | null;     // Statically passed interpolation var names, or null to skip check
  context?: string;                   // i18next context value (e.g. "male", or "*" when dynamic)
  filePath: string;
  line: number;                       // 1-indexed
  column: number;                     // 1-indexed
}

export type DiagnosticType =
  | "UNUSED_KEY"
  | "MISSING_KEY"
  | "INTERPOLATION_MISMATCH"
  | "DYNAMIC_KEY_DETECTED"
  | "UNRESOLVED_KEY"
  | "EMPTY_VALUE"
  | "DUPLICATE_KEY"
  | "CALLSITE_INTERPOLATION_MISMATCH";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface Diagnostic {
  type: DiagnosticType;
  severity: DiagnosticSeverity;
  key: string;
  locale?: string;
  message: string;
  expectedVars?: string[];
  actualVars?: string[];
  location?: {
    filePath: string;
    line: number;
    column: number;
  };
}

export interface LintReport {
  summary: {
    totalFilesScanned: number;
    totalKeysFound: number;
    unusedCount: number;
    missingCount: number;
    mismatchCount: number;
    dynamicCount: number;
    unresolvedCount?: number;
    emptyValueCount?: number;
    duplicateKeyCount?: number;
    callsiteMismatchCount?: number;
    durationMs: number;
  };
  diagnostics: Diagnostic[];
}

export interface LocaleMap {
  [localeCode: string]: string;       // Raw JSON string content per locale
}

export interface FlattenedLocaleEntry {
  value: string;
  jsonPath: Array<string | number>;
  line: number;
  column: number;
}

export interface DuplicateLocaleKey {
  key: string;
  line: number;
  column: number;
}

export interface FlattenedLocale {
  values: Record<string, string>;
  entries: Record<string, FlattenedLocaleEntry>;
  duplicates?: DuplicateLocaleKey[];
}
