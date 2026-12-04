import { mkdir, writeFile } from "node:fs/promises";
import { dirname, posix, resolve } from "node:path";
import {
  analyzeProject,
  flattenLocale,
  hasPluralVariantsInLocale,
  matchesIgnorePatterns,
  pruneUnusedKeys,
  scanSource,
  scanSourceFile,
  stripPluralSuffix,
  syncMissingKeys,
  type ExtractedKey,
  type LintConfig,
  type LintReport,
  type ScanOptions,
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
  type DiscoveredLocaleFile,
  type DiscoveredWorkspace,
} from "./fs-walker.js";
import {
  formatGithubReport,
  formatJsonReport,
  formatSarifReport,
  formatTerminalReport,
  type ReportFormat,
  type ReporterOptions,
} from "./reporter.js";
import { createProgramTypeResolver } from "./type-resolver.js";

export * from "@locale-lint/core";
export {
  ConfigError,
  defineConfig,
  resolveConfig,
  discoverWorkspaceFiles,
  resolveUnusedKeysForLocaleFile,
  formatGithubReport,
  formatJsonReport,
  formatSarifReport,
  formatTerminalReport,
  type CliFlagOverrides,
  type DiscoveredLocaleFile,
  type ReportFormat,
  type ReporterOptions,
};

export interface RunCheckResult {
  config: LintConfig;
  report: LintReport;
  exitCode: 0 | 1;
}

export interface RunFixFileChange {
  filePath: string;
  locale: string;
  namespace?: string;
  removedKeys: string[];
  before: string;
  after: string;
}

export interface RunFixResult {
  config: LintConfig;
  report: LintReport;
  modifiedFiles: RunFixFileChange[];
  totalRemovedKeys: number;
  blockedByUnresolved: boolean;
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
  workspace: DiscoveredWorkspace
): ExtractedKey[] {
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
        config.maxUnionExpansion
      )
    : undefined;

  const extractedKeys: ExtractedKey[] = [];
  for (const sf of workspace.sourceFiles) {
    if (programCtx) {
      const programSf = programCtx.getSourceFile(sf.absolutePath);
      if (programSf) {
        extractedKeys.push(
          ...scanSourceFile(programSf, sf.filePath, {
            ...baseScanOptions,
            typeResolver: programCtx.resolver,
          })
        );
        continue;
      }
    }
    extractedKeys.push(...scanSource(sf.content, sf.filePath, baseScanOptions));
  }

  return extractedKeys;
}

/**
 * Runs a full project translation check in `cwd`.
 * - Always returns `exitCode: 1` if any `error`-severity diagnostic is found.
 * - When `options.ci` is true, `warning`-severity diagnostics also trigger `exitCode: 1`.
 */
export async function runCheck(
  cwd: string,
  overrides?: CliFlagOverrides & { ci?: boolean }
): Promise<RunCheckResult> {
  const startTime = Date.now();
  const config = await resolveConfig(cwd, overrides);
  const workspace = await discoverWorkspaceFiles(cwd, config);
  const extractedKeys = scanWorkspaceSources(cwd, config, workspace);

  const durationMs = Math.max(1, Date.now() - startTime);
  const report = analyzeProject(extractedKeys, workspace.localeMap, config, {
    totalFilesScanned: workspace.sourceFiles.length,
    durationMs,
    localeFilePaths: workspace.localeFilePaths,
  });

  const hasErrors = report.diagnostics.some((d) => d.severity === "error");
  const hasWarningsInCi =
    Boolean(overrides?.ci) &&
    report.diagnostics.some((d) => d.severity === "warning");

  return {
    config,
    report,
    exitCode: hasErrors || hasWarningsInCi ? 1 : 0,
  };
}

/**
 * Runs dead-key pruning across all locale files in `cwd`.
 * - Strips each file's namespace prefix before calling `pruneUnusedKeys()` on namespaced locale files.
 * - Safety Guard: If any unscoped `UNRESOLVED_KEY` expression exists (e.g. `t(dynamicUnknownVar)` with no namespace bound),
 *   refuses to prune unless `overrides.force` is true so active keys are never accidentally deleted.
 */
export async function runFix(
  cwd: string,
  overrides?: CliFlagOverrides & { dryRun?: boolean; force?: boolean }
): Promise<RunFixResult> {
  const startTime = Date.now();
  const config = await resolveConfig(cwd, overrides);
  const workspace = await discoverWorkspaceFiles(cwd, config);
  const extractedKeys = scanWorkspaceSources(cwd, config, workspace);

  const durationMs = Math.max(1, Date.now() - startTime);
  const report = analyzeProject(extractedKeys, workspace.localeMap, config, {
    totalFilesScanned: workspace.sourceFiles.length,
    durationMs,
    localeFilePaths: workspace.localeFilePaths,
  });

  const hasUnscopedUnresolved = extractedKeys.some(
    (k) => k.isUnresolved && !k.isDynamicPrefix
  );

  if (hasUnscopedUnresolved && !overrides?.force) {
    return {
      config,
      report,
      modifiedFiles: [],
      totalRemovedKeys: 0,
      blockedByUnresolved: true,
    };
  }

  // Group UNUSED_KEY diagnostics by locale
  const unusedByLocale = new Map<string, string[]>();
  for (const diag of report.diagnostics) {
    if (diag.type === "UNUSED_KEY" && diag.locale) {
      const list = unusedByLocale.get(diag.locale) ?? [];
      list.push(diag.key);
      unusedByLocale.set(diag.locale, list);
    }
  }

  const modifiedFiles: RunFixFileChange[] = [];
  let totalRemovedKeys = 0;

  for (const localeFile of workspace.localeFiles) {
    const localeUnused = unusedByLocale.get(localeFile.locale);
    if (!localeUnused || localeUnused.length === 0) continue;

    const localUnusedKeys = resolveUnusedKeysForLocaleFile(
      localeUnused,
      localeFile,
      config.keySeparator
    );
    if (localUnusedKeys.length === 0) continue;

    const after = pruneUnusedKeys(
      localeFile.rawContent,
      localUnusedKeys,
      config.keySeparator
    );

    if (after !== localeFile.rawContent) {
      if (!overrides?.dryRun) {
        await writeFile(localeFile.absolutePath, after, "utf8");
      }
      modifiedFiles.push({
        filePath: localeFile.filePath,
        locale: localeFile.locale,
        namespace: localeFile.namespace,
        removedKeys: localUnusedKeys,
        before: localeFile.rawContent,
        after,
      });
      totalRemovedKeys += localUnusedKeys.length;
    }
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
 * Supports flat (`locales/en.json`) and namespaced (`public/locales/en/auth.json`) layouts,
 * creating missing target namespace JSON files automatically when needed.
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
    const baseFlattened = flattenLocale(baseFile.rawContent, {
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

      const targetFlattened = flattenLocale(targetRawBefore, {
        keySeparator: config.keySeparator,
        filePath: targetRelPath,
      });

      const missingEntries: SyncMissingEntry[] = [];
      for (const [localKey, baseEntry] of Object.entries(baseFlattened.entries)) {
        const fullKey = baseFile.namespace
          ? `${baseFile.namespace}${config.keySeparator}${localKey}`
          : localKey;
        if (matchesIgnorePatterns(fullKey, config.ignoreKeys)) {
          continue;
        }
        if (Object.prototype.hasOwnProperty.call(targetFlattened.values, localKey)) {
          continue;
        }
        const pluralBase = stripPluralSuffix(localKey);
        if (
          pluralBase &&
          !Object.prototype.hasOwnProperty.call(baseFlattened.values, pluralBase) &&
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
