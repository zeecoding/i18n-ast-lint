import { mkdir, writeFile } from "node:fs/promises";
import { dirname, posix, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  analyzeProject,
  flattenLocale,
  hasPluralVariantsInLocale,
  matchesIgnorePatterns,
  pruneUnusedKeys,
  scanSourceDetailed,
  scanSourceFileDetailed,
  stripPluralSuffix,
  syncMissingKeys,
  type ExtractedKey,
  type LintConfig,
  type LintReport,
  type ScanOptions,
  type SourceParseError,
  type SyncMissingEntry,
} from "@locale-lint/core";
import {
  ConfigError,
  defineConfig,
  resolveConfig,
  type CliFlagOverrides,
} from "./config.js";
import {
  discoverWorkspaceFiles,
  resolveUnusedKeysForLocaleFile,
  resolveUnusedTargetsForLocaleFile,
  type DiscoveredLocaleFile,
  type DiscoveredWorkspace,
  type LocalUnusedTarget,
} from "./fs-walker.js";
import {
  formatGithubReport,
  formatJsonReport,
  formatSarifReport,
  formatTerminalReport,
  type ReportFormat,
  type ReporterOptions,
} from "./reporter.js";
import {
  createProgramTypeResolver,
  type CreateTypeResolverOptions,
  type ProgramTypeResolverContext,
  type TypeAwareProfile,
} from "./type-resolver.js";

export * from "@locale-lint/core";
export {
  ConfigError,
  defineConfig,
  resolveConfig,
  discoverWorkspaceFiles,
  resolveUnusedKeysForLocaleFile,
  resolveUnusedTargetsForLocaleFile,
  formatGithubReport,
  formatJsonReport,
  formatSarifReport,
  formatTerminalReport,
  createProgramTypeResolver,
  type CliFlagOverrides,
  type CreateTypeResolverOptions,
  type DiscoveredLocaleFile,
  type LocalUnusedTarget,
  type ProgramTypeResolverContext,
  type ReportFormat,
  type ReporterOptions,
  type TypeAwareProfile,
};

export interface RunCheckResult {
  config: LintConfig;
  report: LintReport;
  exitCode: 0 | 1;
  formattedReport?: string;
  profile?: TypeAwareProfile;
}

export interface RunFixFileChange {
  filePath: string;
  locale: string;
  namespace?: string;
  removedKeys: string[];
  backupPath?: string;
  before: string;
  after: string;
}

export interface RunFixResult {
  config: LintConfig;
  report: LintReport;
  modifiedFiles: RunFixFileChange[];
  totalRemovedKeys: number;
  blockedByUnresolved: boolean;
  blockedByParseErrors?: boolean;
  blockedByThreshold?: boolean;
  blockedReason?: string;
}

export interface RunSyncFileChange {
  filePath: string;
  locale: string;
  namespace?: string;
  addedKeys: string[];
  created: boolean;
  before: string;
  after: string;
}

export interface RunSyncResult {
  config: LintConfig;
  baseLocale?: string;
  modifiedFiles: RunSyncFileChange[];
  totalAddedKeys: number;
}

function scanWorkspaceSources(
  cwd: string,
  config: LintConfig,
  workspace: DiscoveredWorkspace,
  typeResolverOptions?: CreateTypeResolverOptions
): {
  extractedKeys: ExtractedKey[];
  parseErrors: SourceParseError[];
  programCtx?: ProgramTypeResolverContext;
  astScanMs: number;
} {
  const baseScanOptions: ScanOptions = {
    namespaceSeparator: config.namespaceSeparator,
    keySeparator: config.keySeparator,
    defaultNamespace: workspace.inferredDefaultNamespace,
    maxUnionExpansion: config.maxUnionExpansion,
    customHooks: config.customHooks,
    customFunctions: config.customFunctions,
  };

  const programCtx = config.typeAware
    ? createProgramTypeResolver(
        cwd,
        workspace.sourceFiles.map((sf) => sf.absolutePath),
        config.tsconfigPath,
        config.maxUnionExpansion,
        typeResolverOptions
      )
    : undefined;

  const enableProfile = Boolean(typeResolverOptions?.profile);
  const scanStart = enableProfile ? performance.now() : 0;
  const extractedKeys: ExtractedKey[] = [];
  const parseErrors: SourceParseError[] = [];

  for (const sf of workspace.sourceFiles) {
    if (programCtx) {
      const programSf = programCtx.getSourceFile(sf.absolutePath);
      if (programSf) {
        const res = scanSourceFileDetailed(programSf, sf.filePath, {
          ...baseScanOptions,
          typeResolver: programCtx.resolver,
        });
        extractedKeys.push(...res.keys);
        parseErrors.push(...res.parseErrors);
        continue;
      }
    }
    const res = scanSourceDetailed(sf.content, sf.filePath, baseScanOptions);
    extractedKeys.push(...res.keys);
    parseErrors.push(...res.parseErrors);
  }
  const astScanMs = enableProfile ? performance.now() - scanStart : 0;

  return { extractedKeys, parseErrors, programCtx, astScanMs };
}

/**
 * Runs a full project translation check in `cwd`.
 * - Always returns `exitCode: 1` if any `error`-severity diagnostic is found.
 * - When `options.ci` is true, `warning`-severity diagnostics also trigger `exitCode: 1`.
 */
export async function runCheck(
  cwd: string,
  overrides?: CliFlagOverrides & {
    ci?: boolean;
    profile?: boolean;
    narrowRoots?: boolean;
    reportFormat?: ReportFormat;
  }
): Promise<RunCheckResult> {
  const enableProfile = Boolean(overrides?.profile);
  const totalStart = enableProfile ? performance.now() : 0;
  const startTime = Date.now();

  const discoveryStart = enableProfile ? performance.now() : 0;
  const config = await resolveConfig(cwd, overrides);
  const workspace = await discoverWorkspaceFiles(cwd, config);
  const workspaceDiscoveryMs = enableProfile
    ? performance.now() - discoveryStart
    : 0;

  const { extractedKeys, parseErrors, programCtx, astScanMs: rawAstScanMs } =
    scanWorkspaceSources(
      cwd,
      config,
      workspace,
      overrides?.narrowRoots !== undefined || enableProfile
        ? {
            ...(overrides?.narrowRoots !== undefined
              ? { narrowRoots: overrides.narrowRoots }
              : {}),
            profile: enableProfile,
          }
        : undefined
    );

  const localeStart = enableProfile ? performance.now() : 0;
  const durationMs = Math.max(1, Date.now() - startTime);
  const report = analyzeProject(extractedKeys, workspace.localeMap, config, {
    totalFilesScanned: workspace.sourceFiles.length,
    durationMs,
    localeFilePaths: workspace.localeFilePaths,
    localeFileUnits: workspace.localeFileUnits,
    parseErrors,
  });
  const localeAnalysisMs = enableProfile ? performance.now() - localeStart : 0;

  const hasErrors = report.diagnostics.some((d) => d.severity === "error");
  const hasWarningsInCi =
    Boolean(overrides?.ci) &&
    report.diagnostics.some((d) => d.severity === "warning");

  let formattedReport: string | undefined;
  let reportGenMs: number | undefined;
  if (overrides?.reportFormat) {
    const fmtStart = enableProfile ? performance.now() : 0;
    if (overrides.reportFormat === "json") {
      formattedReport = formatJsonReport(report);
    } else if (overrides.reportFormat === "github") {
      formattedReport = formatGithubReport(report);
    } else if (overrides.reportFormat === "sarif") {
      formattedReport = formatSarifReport(report);
    } else {
      formattedReport = formatTerminalReport(report, { ci: overrides.ci });
    }
    if (enableProfile) {
      reportGenMs = +(performance.now() - fmtStart).toFixed(2);
    }
  }

  let profile: TypeAwareProfile | undefined;
  if (enableProfile && programCtx) {
    const baseProfile = programCtx.getProfile();
    const exclusiveAstScanMs = Math.max(
      0,
      rawAstScanMs - baseProfile.typeQueryMs
    );
    const totalMs = performance.now() - totalStart;
    const mem = process.memoryUsage();
    profile = {
      ...baseProfile,
      workspaceDiscoveryMs: +workspaceDiscoveryMs.toFixed(2),
      astScanMs: +exclusiveAstScanMs.toFixed(2),
      localeAnalysisMs: +localeAnalysisMs.toFixed(2),
      ...(reportGenMs !== undefined ? { reportGenMs } : {}),
      totalMs: +totalMs.toFixed(2),
      heapUsedBytes: mem.heapUsed,
      rssBytes: mem.rss,
    };
  }

  return {
    config,
    report,
    exitCode: hasErrors || hasWarningsInCi ? 1 : 0,
    ...(formattedReport !== undefined ? { formattedReport } : {}),
    ...(profile ? { profile } : {}),
  };
}

/**
 * Runs dead-key pruning across all locale files in `cwd`.
 * - Safety Guards (overridable only with explicit `force: true`):
 *   1. Refuses to prune if any source file has syntax parse errors or if 0 source files were scanned.
 *   2. Refuses to prune if any unscoped `UNRESOLVED_KEY` expression exists.
 *   3. Refuses to prune if planned deletions exceed `maxDeletions` or `maxDeletionRatio` (default 0.8 when >= 10 keys).
 */
export async function runFix(
  cwd: string,
  overrides?: CliFlagOverrides & {
    dryRun?: boolean;
    force?: boolean;
    backup?: boolean;
    maxDeletions?: number;
  }
): Promise<RunFixResult> {
  const startTime = Date.now();
  const config = await resolveConfig(cwd, overrides);
  const workspace = await discoverWorkspaceFiles(cwd, config);
  const { extractedKeys, parseErrors } = scanWorkspaceSources(
    cwd,
    config,
    workspace
  );

  const durationMs = Math.max(1, Date.now() - startTime);
  const report = analyzeProject(extractedKeys, workspace.localeMap, config, {
    totalFilesScanned: workspace.sourceFiles.length,
    durationMs,
    localeFilePaths: workspace.localeFilePaths,
    localeFileUnits: workspace.localeFileUnits,
    parseErrors,
  });

  if (!overrides?.force) {
    if (workspace.sourceFiles.length === 0) {
      return {
        config,
        report,
        modifiedFiles: [],
        totalRemovedKeys: 0,
        blockedByUnresolved: false,
        blockedByParseErrors: true,
        blockedReason:
          "No source files were discovered in configured srcDir; refusing to prune all locale keys without --force.",
      };
    }

    if (parseErrors.length > 0) {
      return {
        config,
        report,
        modifiedFiles: [],
        totalRemovedKeys: 0,
        blockedByUnresolved: false,
        blockedByParseErrors: true,
        blockedReason: `Found ${parseErrors.length} source syntax parse error(s); partial AST scan could cause unsafe deletions. Fix syntax errors or pass --force.`,
      };
    }

    const hasUnscopedUnresolved = extractedKeys.some(
      (k) => k.isUnresolved && !k.isDynamicPrefix
    );
    if (hasUnscopedUnresolved) {
      return {
        config,
        report,
        modifiedFiles: [],
        totalRemovedKeys: 0,
        blockedByUnresolved: true,
        blockedReason:
          "Unresolved dynamic translation call(s) could not be statically analyzed.",
      };
    }
  }

  // Group UNUSED_KEY diagnostics by locale
  const unusedByLocale = new Map<
    string,
    Array<{ key: string; jsonPath?: Array<string | number>; filePath?: string }>
  >();
  for (const diag of report.diagnostics) {
    if (diag.type === "UNUSED_KEY" && diag.locale) {
      const list = unusedByLocale.get(diag.locale) ?? [];
      list.push({
        key: diag.key,
        jsonPath: diag.jsonPath,
        filePath: diag.location?.filePath,
      });
      unusedByLocale.set(diag.locale, list);
    }
  }

  // Compute planned edits upfront so threshold checks execute before any disk writes
  const plannedEdits: Array<{
    localeFile: DiscoveredLocaleFile;
    targets: LocalUnusedTarget[];
    after: string;
  }> = [];
  let totalPlannedDeletes = 0;
  let totalLocaleEntries = 0;

  for (const lf of workspace.localeFiles) {
    totalLocaleEntries +=
      lf.flattened?.allEntries?.length ??
      Object.keys(lf.flattened?.entries ?? {}).length;

    const localeUnused = unusedByLocale.get(lf.locale);
    if (!localeUnused || localeUnused.length === 0) continue;

    const targets = resolveUnusedTargetsForLocaleFile(
      localeUnused,
      lf,
      config.keySeparator
    );
    if (targets.length === 0) continue;

    const after = pruneUnusedKeys(
      lf.rawContent,
      targets.map((t) => t.target),
      config.keySeparator
    );

    if (after !== lf.rawContent) {
      plannedEdits.push({ localeFile: lf, targets, after });
      totalPlannedDeletes += targets.length;
    }
  }

  if (!overrides?.force && totalPlannedDeletes > 0) {
    const maxDeletions = overrides?.maxDeletions ?? config.maxDeletions;
    if (maxDeletions !== undefined && totalPlannedDeletes > maxDeletions) {
      return {
        config,
        report,
        modifiedFiles: [],
        totalRemovedKeys: 0,
        blockedByUnresolved: false,
        blockedByThreshold: true,
        blockedReason: `Planned pruning of ${totalPlannedDeletes} key(s) exceeds maxDeletions limit (${maxDeletions}). Pass --force to override.`,
      };
    }

    const maxRatio = config.maxDeletionRatio ?? 0.8;
    if (
      totalLocaleEntries >= 10 &&
      totalPlannedDeletes / totalLocaleEntries > maxRatio
    ) {
      const pct = Math.round((totalPlannedDeletes / totalLocaleEntries) * 100);
      return {
        config,
        report,
        modifiedFiles: [],
        totalRemovedKeys: 0,
        blockedByUnresolved: false,
        blockedByThreshold: true,
        blockedReason: `Safety threshold exceeded: ${totalPlannedDeletes} of ${totalLocaleEntries} entries (${pct}%) would be deleted (limit ${Math.round(maxRatio * 100)}%). Verify --src / framework patterns or pass --force.`,
      };
    }
  }

  const modifiedFiles: RunFixFileChange[] = [];
  let totalRemovedKeys = 0;

  for (const edit of plannedEdits) {
    const { localeFile, targets, after } = edit;
    let backupPath: string | undefined;

    if (!overrides?.dryRun) {
      if (overrides?.backup) {
        const bakAbs = `${localeFile.absolutePath}.bak`;
        await writeFile(bakAbs, localeFile.rawContent, "utf8");
        backupPath = `${localeFile.filePath}.bak`;
      }
      await writeFile(localeFile.absolutePath, after, "utf8");
    }

    modifiedFiles.push({
      filePath: localeFile.filePath,
      locale: localeFile.locale,
      namespace: localeFile.namespace,
      removedKeys: targets.map((t) => t.key),
      ...(backupPath ? { backupPath } : {}),
      before: localeFile.rawContent,
      after,
    });
    totalRemovedKeys += targets.length;
  }

  return {
    config,
    report,
    modifiedFiles,
    totalRemovedKeys,
    blockedByUnresolved: false,
  };
}

/**
 * Format-preserving synchronization of missing keys from the base locale into all target locales.
 */
export async function runSync(
  cwd: string,
  overrides?: CliFlagOverrides & {
    dryRun?: boolean;
    placeholder?: string;
    copyBase?: boolean;
  }
): Promise<RunSyncResult> {
  const config = await resolveConfig(cwd, overrides);
  const workspace = await discoverWorkspaceFiles(cwd, config);

  const localeCodes = Array.from(
    new Set(workspace.localeFiles.map((f) => f.locale))
  ).sort();
  const baseLocale = localeCodes.includes(config.baseLocale)
    ? config.baseLocale
    : localeCodes.includes("en")
      ? "en"
      : localeCodes[0];

  if (!baseLocale) {
    return {
      config,
      baseLocale: undefined,
      modifiedFiles: [],
      totalAddedKeys: 0,
    };
  }

  const baseFiles = workspace.localeFiles.filter((f) => f.locale === baseLocale);
  const targetLocales = localeCodes.filter((c) => c !== baseLocale);
  const modifiedFiles: RunSyncFileChange[] = [];
  let totalAddedKeys = 0;

  for (const baseFile of baseFiles) {
    const baseFlattened =
      baseFile.flattened ??
      flattenLocale(baseFile.rawContent, {
        keySeparator: config.keySeparator,
        filePath: baseFile.filePath,
      });

    for (const targetLocale of targetLocales) {
      const existingTarget = workspace.localeFiles.find(
        (f) => f.locale === targetLocale && f.namespace === baseFile.namespace
      );

      let targetRelPath: string;
      let targetAbsPath: string;
      let targetRawBefore: string;
      let created = false;

      if (existingTarget) {
        targetRelPath = existingTarget.filePath;
        targetAbsPath = existingTarget.absolutePath;
        targetRawBefore = existingTarget.rawContent;
      } else {
        created = true;
        const baseEol = baseFile.rawContent.includes("\r\n") ? "\r\n" : "\n";
        targetRawBefore = `{}${baseEol}`;
        const localesPosix = config.localesDir.split("\\").join("/");
        if (baseFile.namespace) {
          const nsFileRel = `${baseFile.namespace.split(config.keySeparator).join("/")}.json`;
          targetRelPath = posix.join(localesPosix, targetLocale, nsFileRel);
        } else {
          targetRelPath = posix.join(localesPosix, `${targetLocale}.json`);
        }
        targetAbsPath = resolve(cwd, targetRelPath);
      }

      const targetFlattened =
        existingTarget?.flattened ??
        flattenLocale(targetRawBefore, {
          keySeparator: config.keySeparator,
          filePath: targetRelPath,
        });

      const missingEntries: SyncMissingEntry[] = [];
      const baseRecords =
        baseFlattened.allEntries ??
        Object.entries(baseFlattened.entries).map(([k, e]) => ({
          ...e,
          key: k,
          pathId: JSON.stringify(e.jsonPath),
        }));

      for (const baseEntry of baseRecords) {
        const localKey = baseEntry.key;
        const fullKey = baseFile.namespace
          ? `${baseFile.namespace}${config.keySeparator}${localKey}`
          : localKey;
        if (matchesIgnorePatterns(fullKey, config.ignoreKeys, config.keySeparator)) {
          continue;
        }
        if (
          Object.prototype.hasOwnProperty.call(targetFlattened.values, localKey)
        ) {
          continue;
        }
        const pluralBase = stripPluralSuffix(localKey);
        if (
          pluralBase &&
          !Object.prototype.hasOwnProperty.call(
            baseFlattened.values,
            pluralBase
          ) &&
          hasPluralVariantsInLocale(pluralBase, targetFlattened.values)
        ) {
          continue;
        }

        missingEntries.push({
          key: fullKey,
          jsonPath: baseEntry.jsonPath,
          baseValue: baseEntry.value,
        });
      }

      if (missingEntries.length === 0) continue;

      const after = syncMissingKeys(targetRawBefore, missingEntries, {
        placeholder: overrides?.placeholder,
        copyBase: overrides?.copyBase,
      });

      if (after !== targetRawBefore) {
        if (!overrides?.dryRun) {
          await mkdir(dirname(targetAbsPath), { recursive: true });
          await writeFile(targetAbsPath, after, "utf8");
        }
        modifiedFiles.push({
          filePath: targetRelPath,
          locale: targetLocale,
          namespace: baseFile.namespace,
          addedKeys: missingEntries.map((e) => e.key),
          created,
          before: targetRawBefore,
          after,
        });
        totalAddedKeys += missingEntries.length;
      }
    }
  }

  return {
    config,
    baseLocale,
    modifiedFiles,
    totalAddedKeys,
  };
}
