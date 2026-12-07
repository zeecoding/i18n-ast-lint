import type { Diagnostic, DiagnosticType, LintReport } from "@locale-lint/core";
import { CLI_VERSION } from "./version.js";

export type ReportFormat = "terminal" | "json" | "github" | "sarif";

export interface ReporterOptions {
  ci?: boolean;
}

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
} as const;

/**
 * Formats a `LintReport` as a grouped, human-readable terminal report.
 * When `options.ci` is true (or `NO_COLOR` is set), all ANSI color escape sequences are omitted.
 */
export function formatTerminalReport(
  report: LintReport,
  options?: ReporterOptions
): string {
  const useColor = !options?.ci && !process.env.NO_COLOR;
  const c = (code: string, text: string): string =>
    useColor ? `${code}${text}${ANSI.reset}` : text;

  const lines: string[] = [];
  lines.push(
    c(
      ANSI.bold,
      `i18n-ast-lint v${CLI_VERSION} — Scanned ${report.summary.totalFilesScanned} source file(s) in ${report.summary.durationMs}ms`
    )
  );
  lines.push("");

  if (report.diagnostics.length === 0) {
    lines.push(c(ANSI.green, "✓ All translation keys and interpolations are in sync."));
    return lines.join("\n");
  }

  const unresolvedItems = report.diagnostics.filter(
    (d) => d.type === "UNRESOLVED_KEY"
  );

  const groups: Array<{
    title: string;
    items: Diagnostic[];
    color: string;
  }> = [
    {
      title: `PARSE ERRORS (${report.summary.parseErrorCount ?? 0})`,
      items: report.diagnostics.filter((d) => d.type === "PARSE_ERROR"),
      color: ANSI.red,
    },
    {
      title: `MISSING KEYS (${report.summary.missingCount})`,
      items: report.diagnostics.filter((d) => d.type === "MISSING_KEY"),
      color: ANSI.red,
    },
    {
      title: `DUPLICATE KEYS (${report.summary.duplicateKeyCount ?? 0})`,
      items: report.diagnostics.filter((d) => d.type === "DUPLICATE_KEY"),
      color: ANSI.red,
    },
    {
      title: `KEY COLLISIONS (${report.summary.keyCollisionCount ?? 0})`,
      items: report.diagnostics.filter((d) => d.type === "KEY_COLLISION"),
      color: ANSI.red,
    },
    {
      title: `INTERPOLATION MISMATCHES (${report.summary.mismatchCount})`,
      items: report.diagnostics.filter((d) => d.type === "INTERPOLATION_MISMATCH"),
      color: ANSI.red,
    },
    {
      title: `INVALID ICU SYNTAX (${report.summary.invalidIcuSyntaxCount ?? 0})`,
      items: report.diagnostics.filter((d) => d.type === "INVALID_ICU_SYNTAX"),
      color: ANSI.yellow,
    },
    {
      title: `CALLSITE INTERPOLATION MISMATCHES (${report.summary.callsiteMismatchCount ?? 0})`,
      items: report.diagnostics.filter(
        (d) => d.type === "CALLSITE_INTERPOLATION_MISMATCH"
      ),
      color: ANSI.yellow,
    },
    {
      title: `EMPTY VALUES (${report.summary.emptyValueCount ?? 0})`,
      items: report.diagnostics.filter((d) => d.type === "EMPTY_VALUE"),
      color: ANSI.yellow,
    },
    {
      title: `UNUSED KEYS (${report.summary.unusedCount})`,
      items: report.diagnostics.filter((d) => d.type === "UNUSED_KEY"),
      color: ANSI.yellow,
    },
    {
      title: `UNRESOLVED DYNAMIC CALLS (${unresolvedItems.length})`,
      items: unresolvedItems,
      color: ANSI.yellow,
    },
    {
      title: `DYNAMIC PREFIXES PROTECTED (${report.summary.dynamicCount})`,
      items: report.diagnostics.filter((d) => d.type === "DYNAMIC_KEY_DETECTED"),
      color: ANSI.cyan,
    },
  ];

  for (const group of groups) {
    if (group.items.length === 0) continue;
    lines.push(c(ANSI.bold, c(group.color, `■ ${group.title}`)));

    for (const diag of group.items) {
      const badge =
        diag.severity === "error"
          ? c(ANSI.red, "ERROR")
          : diag.severity === "warning"
            ? c(ANSI.yellow, "WARN ")
            : c(ANSI.cyan, "INFO ");

      const loc = diag.location
        ? c(
            ANSI.dim,
            `${diag.location.filePath}:${diag.location.line}:${diag.location.column}`
          )
        : "";

      const localeTag = diag.locale ? `[${diag.locale}] ` : "";
      lines.push(`  ${badge} ${localeTag}${c(ANSI.bold, diag.key)} ${loc}`);
      lines.push(`        ${diag.message}`);
      if (diag.suggestion) {
        lines.push(`        ${c(ANSI.dim, `Fix: ${diag.suggestion}`)}`);
      }
    }
    lines.push("");
  }

  const errorCount = report.diagnostics.filter((d) => d.severity === "error").length;
  const warnCount = report.diagnostics.filter((d) => d.severity === "warning").length;

  lines.push(
    c(
      ANSI.bold,
      `Summary: ${errorCount} error(s), ${warnCount} warning(s), ${report.summary.dynamicCount} dynamic prefix(es) (${report.summary.durationMs}ms)`
    )
  );

  return lines.join("\n");
}

/**
 * Serializes a `LintReport` as raw JSON without ANSI colors or banners.
 */
export function formatJsonReport(report: LintReport): string {
  return JSON.stringify(report, null, 2);
}

/**
 * Formats a `LintReport` as GitHub Actions workflow annotation commands
 * (`::error`, `::warning`, `::notice`) for inline PR diff annotations.
 */
export function formatGithubReport(report: LintReport): string {
  const lines: string[] = [];
  for (const diag of report.diagnostics) {
    const level =
      diag.severity === "error"
        ? "error"
        : diag.severity === "warning"
          ? "warning"
          : "notice";

    const props: string[] = [];
    if (diag.location) {
      props.push(
        `file=${escapeGithubProperty(diag.location.filePath.replace(/\\/g, "/"))}`
      );
      props.push(`line=${Math.max(1, diag.location.line)}`);
      props.push(`col=${Math.max(1, diag.location.column)}`);
    }
    props.push(`title=${diag.type}`);

    const localePrefix = diag.locale ? `[${diag.locale}] ` : "";
    const msg = escapeGithubData(`${localePrefix}${diag.message}`);
    lines.push(`::${level} ${props.join(",")}::${msg}`);
  }
  return lines.join("\n");
}

interface SarifRuleDefinition {
  id: DiagnosticType;
  name: string;
  shortDescription: { text: string };
  fullDescription: { text: string };
  help: { text: string };
  defaultConfiguration: { level: "error" | "warning" | "note" };
}

const SARIF_RULES: SarifRuleDefinition[] = [
  {
    id: "MISSING_KEY",
    name: "MissingTranslationKey",
    shortDescription: { text: "Translation key is missing from a locale file." },
    fullDescription: {
      text: "A translation key referenced in source code or present in the base locale is missing from the checked locale.",
    },
    help: { text: "Add the missing key to the target locale file or run `i18n-ast-lint sync`." },
    defaultConfiguration: { level: "error" },
  },
  {
    id: "UNUSED_KEY",
    name: "UnusedTranslationKey",
    shortDescription: {
      text: "Translation key in locale file is never referenced in source code.",
    },
    fullDescription: {
      text: "A translation key present in a locale file has no matching static reference, dynamic prefix, plural link, or ignore pattern in source code.",
    },
    help: { text: "Remove dead keys with `i18n-ast-lint fix --dry-run` or add intentional dynamic keys to `ignoreKeys`." },
    defaultConfiguration: { level: "error" },
  },
  {
    id: "INTERPOLATION_MISMATCH",
    name: "InterpolationMismatch",
    shortDescription: {
      text: "Interpolation placeholders differ from the base locale.",
    },
    fullDescription: {
      text: "A target locale translation contains a different set of `{{var}}`, `{var}`, or `<tag>` rich-text placeholders than the base locale.",
    },
    help: { text: "Align the placeholder variable names and rich-text tags with the base locale." },
    defaultConfiguration: { level: "error" },
  },
  {
    id: "CALLSITE_INTERPOLATION_MISMATCH",
    name: "CallsiteInterpolationMismatch",
    shortDescription: {
      text: "Source translation call is missing required interpolation placeholders.",
    },
    fullDescription: {
      text: "A statically analyzed translation call omits one or more placeholder arguments required by the base locale message.",
    },
    help: { text: "Pass the missing placeholder properties in the translation options object." },
    defaultConfiguration: { level: "warning" },
  },
  {
    id: "EMPTY_VALUE",
    name: "EmptyTranslationValue",
    shortDescription: {
      text: "Translation value in locale file is empty or whitespace-only.",
    },
    fullDescription: {
      text: "A locale key contains an empty string or whitespace-only string value.",
    },
    help: { text: "Provide a translated string for the locale key." },
    defaultConfiguration: { level: "warning" },
  },
  {
    id: "DUPLICATE_KEY",
    name: "DuplicateLocaleKey",
    shortDescription: {
      text: "Duplicate key in JSON locale file silently overwrites an earlier entry.",
    },
    fullDescription: {
      text: "Two sibling JSON properties share the exact same key name inside an object.",
    },
    help: { text: "Remove or rename the duplicate JSON property." },
    defaultConfiguration: { level: "error" },
  },
  {
    id: "KEY_COLLISION",
    name: "FlattenedKeyCollision",
    shortDescription: {
      text: "Distinct JSON paths collide onto the same flattened key.",
    },
    fullDescription: {
      text: "Both a literal separator key (e.g. `\"auth.login\"`) and a nested object path (`{\"auth\": {\"login\": ...}}`) resolve to the same flattened key.",
    },
    help: { text: "Standardize on either nested objects or literal-dot keys, or configure a different `keySeparator`." },
    defaultConfiguration: { level: "error" },
  },
  {
    id: "PARSE_ERROR",
    name: "SourceSyntaxParseError",
    shortDescription: {
      text: "TypeScript/JavaScript source file contains a syntax error.",
    },
    fullDescription: {
      text: "The TypeScript compiler parser reported a syntax error in a scanned source file, which may cause incomplete AST key extraction.",
    },
    help: { text: "Fix the source file syntax error before trusting unused-key diagnostics or running `fix`." },
    defaultConfiguration: { level: "error" },
  },
  {
    id: "INVALID_ICU_SYNTAX",
    name: "InvalidIcuOrInterpolationSyntax",
    shortDescription: {
      text: "Translation value contains malformed ICU or brace interpolation syntax.",
    },
    fullDescription: {
      text: "Unbalanced braces, empty `{}` placeholders, unclosed quote escapes, or an ICU plural/select block missing an `other` clause was detected.",
    },
    help: { text: "Fix the malformed placeholder syntax or escape literal braces with `'{...}'` or `\\{`." },
    defaultConfiguration: { level: "warning" },
  },
  {
    id: "DYNAMIC_KEY_DETECTED",
    name: "DynamicKeyPrefixProtected",
    shortDescription: {
      text: "Dynamic key prefix detected and protected from pruning.",
    },
    fullDescription: {
      text: "A dynamic template or concatenated key prefix was detected; matching keys in locale files are automatically protected from pruning.",
    },
    help: { text: "Use `--type-aware` or a narrower union type if you want exact branch expansion." },
    defaultConfiguration: { level: "note" },
  },
  {
    id: "UNRESOLVED_KEY",
    name: "UnresolvedDynamicKey",
    shortDescription: {
      text: "Dynamic translation call argument could not be resolved statically.",
    },
    fullDescription: {
      text: "A runtime expression passed to a translation function could not be resolved to static keys or a prefix.",
    },
    help: { text: "Refactor to a literal, union-typed variable, template prefix, or add `// i18n-ast-lint-protect`." },
    defaultConfiguration: { level: "warning" },
  },
];

const SARIF_RULE_INDEX = new Map<DiagnosticType, number>(
  SARIF_RULES.map((rule, idx) => [rule.id, idx])
);

/**
 * Formats a `LintReport` as SARIF 2.1.0 JSON for GitHub Code Scanning and CI security/quality tabs.
 */
export function formatSarifReport(report: LintReport): string {
  const results = report.diagnostics.map((diag) => {
    const level =
      diag.severity === "error"
        ? "error"
        : diag.severity === "warning"
          ? "warning"
          : "note";

    const localePrefix = diag.locale ? `[${diag.locale}] ` : "";
    const ruleIndex = SARIF_RULE_INDEX.get(diag.type) ?? 0;

    return {
      ruleId: diag.type,
      ruleIndex,
      level,
      message: {
        text: `${localePrefix}${diag.message}`,
      },
      ...(diag.location
        ? {
            locations: [
              {
                physicalLocation: {
                  artifactLocation: {
                    uri: diag.location.filePath.replace(/\\/g, "/"),
                  },
                  region: {
                    startLine: Math.max(1, diag.location.line),
                    startColumn: Math.max(1, diag.location.column),
                  },
                },
              },
            ],
          }
        : {}),
      properties: {
        key: diag.key,
        ...(diag.locale ? { locale: diag.locale } : {}),
        ...(diag.confidence ? { confidence: diag.confidence } : {}),
        ...(diag.suggestion ? { suggestion: diag.suggestion } : {}),
      },
    };
  });

  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "i18n-ast-lint",
            version: CLI_VERSION,
            informationUri: "https://github.com/zeecoding/i18n-ast-lint",
            rules: SARIF_RULES,
          },
        },
        results,
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}

function escapeGithubData(input: string): string {
  return input
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

function escapeGithubProperty(input: string): string {
  return escapeGithubData(input)
    .replace(/:/g, "%3A")
    .replace(/,/g, "%2C");
}
