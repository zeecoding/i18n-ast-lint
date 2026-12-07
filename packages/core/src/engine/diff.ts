import {
  DEFAULT_LINT_CONFIG,
  type Diagnostic,
  type DiagnosticSeverity,
  type DuplicateLocaleKey,
  type ExtractedKey,
  type FlattenedLocale,
  type FlattenedLocaleEntry,
  type LintConfig,
  type LintReport,
  type LocaleMap,
  type SourceParseError,
} from "../types.js";
import {
  flattenLocale,
  hasPluralVariantsInLocale,
  stripPluralSuffix,
} from "../locales/flattener.js";
import {
  analyzeInterpolation,
  type InterpolationAnalysis,
} from "../locales/interpolation.js";

export interface LocaleFileUnit {
  locale: string;
  namespace?: string;
  filePath: string;
  rawContent: string;
  flattened?: FlattenedLocale;
}

export interface AnalyzeMeta {
  totalFilesScanned?: number;
  durationMs?: number;
  localeFilePaths?: Record<string, string>;
  localeFileUnits?: Record<string, LocaleFileUnit[]>;
  parseErrors?: SourceParseError[];
}

interface NormalizedEntry {
  key: string;
  value: string;
  jsonPath: Array<string | number>;
  pathId: string;
  line: number;
  column: number;
  filePath: string;
}

interface NormalizedLocaleData {
  values: Record<string, string>;
  entries: Record<string, NormalizedEntry>;
  allEntries: NormalizedEntry[];
  duplicates: Array<DuplicateLocaleKey & { filePath: string }>;
  collisions: Array<{
    key: string;
    entries: Array<FlattenedLocaleEntry & { filePath: string }>;
  }>;
}

/**
 * Compares extracted source translation keys against all discovered locale JSON files
 * and emits structured diagnostics.
 */
export function analyzeProject(
  extractedKeys: ExtractedKey[],
  locales: LocaleMap,
  config?: Partial<LintConfig>,
  meta?: AnalyzeMeta
): LintReport {
  const startTime = Date.now();
  const mergedConfig = mergeConfig(config);
  const localeCodeSet = new Set<string>([
    ...Object.keys(locales),
    ...(meta?.localeFileUnits ? Object.keys(meta.localeFileUnits) : []),
  ]);
  const localeCodes = Array.from(localeCodeSet).sort();
  const baseLocale = resolveBaseLocale(mergedConfig.baseLocale, localeCodes);

  // 1. Separate static keys, dynamic prefixes, and unresolved dynamic calls
  const usedKeys = new Set<string>();
  const subtreeRefKeys = new Set<string>();
  const protectedContextKeys = new Set<string>();
  const firstKeyLocation = new Map<
    string,
    { filePath: string; line: number; column: number }
  >();
  const dynamicPrefixes: string[] = [];
  const seenDynamicPrefixes = new Set<string>();
  const diagnostics: Diagnostic[] = [];

  const parseErrorSeverity: DiagnosticSeverity =
    mergedConfig.failOn.parseError !== false ? "error" : "warning";
  if (meta?.parseErrors) {
    for (const pe of meta.parseErrors) {
      diagnostics.push({
        type: "PARSE_ERROR",
        severity: parseErrorSeverity,
        key: pe.filePath,
        message: `TypeScript/JavaScript syntax error in "${pe.filePath}": ${pe.message}`,
        suggestion:
          "Fix the syntax error so AST scanning is complete before running automatic fixes.",
        confidence: "high",
        location: {
          filePath: pe.filePath,
          line: pe.line,
          column: pe.column,
        },
      });
    }
  }

  for (const item of extractedKeys) {
    if (item.isUnresolved) {
      if (item.isDynamicPrefix && item.key) {
        if (!seenDynamicPrefixes.has(item.key)) {
          seenDynamicPrefixes.add(item.key);
          dynamicPrefixes.push(item.key);
        }
      }
      diagnostics.push({
        type: "UNRESOLVED_KEY",
        severity: "warning",
        key: item.rawKey,
        message: item.isDynamicPrefix
          ? `Unresolved dynamic translation argument "${item.rawKey}"; protected namespace prefix "${item.key}*".`
          : `Unresolved dynamic translation argument "${item.rawKey}" cannot be analyzed statically. Use --force with fix to prune anyway.`,
        suggestion: item.isDynamicPrefix
          ? "Narrow the dynamic argument to a union type or template prefix if stricter checking is desired."
          : "Replace with a literal, union-typed variable, template prefix like `prefix.${var}`, or add // i18n-ast-lint-protect.",
        confidence: "medium",
        location: {
          filePath: item.filePath,
          line: item.line,
          column: item.column,
        },
      });
    } else if (item.isDynamicPrefix) {
      if (!seenDynamicPrefixes.has(item.key)) {
        seenDynamicPrefixes.add(item.key);
        dynamicPrefixes.push(item.key);
      }
      const hint =
        item.fallbackExternalType && !mergedConfig.typeAware
          ? " (tip: pass --type-aware to resolve imported TypeScript unions)"
          : "";
      diagnostics.push({
        type: "DYNAMIC_KEY_DETECTED",
        severity: "info",
        key: item.key,
        message: `Dynamic key prefix "${item.key}*" detected; matching keys in locale files are protected from pruning.${hint}`,
        suggestion:
          item.fallbackExternalType && !mergedConfig.typeAware
            ? "Run with --type-aware to resolve imported TypeScript union or enum values."
            : "Keys matching this prefix are automatically preserved.",
        confidence: "medium",
        location: {
          filePath: item.filePath,
          line: item.line,
          column: item.column,
        },
      });
    } else {
      usedKeys.add(item.key);
      if (item.isSubtreeRef) {
        subtreeRefKeys.add(item.key);
        const subtreePrefix = `${item.key}${mergedConfig.keySeparator}`;
        if (!seenDynamicPrefixes.has(subtreePrefix)) {
          seenDynamicPrefixes.add(subtreePrefix);
          dynamicPrefixes.push(subtreePrefix);
        }
      }
      if (item.context === "*") {
        const ctxPrefix = `${item.key}_`;
        if (!seenDynamicPrefixes.has(ctxPrefix)) {
          seenDynamicPrefixes.add(ctxPrefix);
          dynamicPrefixes.push(ctxPrefix);
        }
      } else if (item.context) {
        protectedContextKeys.add(`${item.key}_${item.context}`);
      }
      if (!firstKeyLocation.has(item.key)) {
        firstKeyLocation.set(item.key, {
          filePath: item.filePath,
          line: item.line,
          column: item.column,
        });
      }
    }
  }

  // 2. Normalize/flatten all locale JSON inputs (preserving collisions & exact per-file paths)
  const flattened: Record<string, NormalizedLocaleData> = {};
  for (const code of localeCodes) {
    const units = meta?.localeFileUnits?.[code];
    if (units && units.length > 0) {
      flattened[code] = buildNormalizedFromUnits(units, mergedConfig.keySeparator);
      continue;
    }
    const raw = locales[code];
    if (raw === undefined) continue;
    const filePath =
      meta?.localeFilePaths?.[code] ?? `${mergedConfig.localesDir}/${code}.json`;
    const flat = flattenLocale(raw, {
      keySeparator: mergedConfig.keySeparator,
      filePath,
    });
    flattened[code] = buildNormalizedFromSingle(flat, filePath);
  }

  const baseFlattened = baseLocale ? flattened[baseLocale] : undefined;
  const baseValues = baseFlattened?.values ?? {};

  const unusedSeverity: DiagnosticSeverity = mergedConfig.failOn.unused
    ? "error"
    : "warning";
  const missingSeverity: DiagnosticSeverity = mergedConfig.failOn.missing
    ? "error"
    : "warning";
  const mismatchSeverity: DiagnosticSeverity = mergedConfig.failOn.interpolationMismatch
    ? "error"
    : "warning";
  const emptyValueSeverity: DiagnosticSeverity = mergedConfig.failOn.emptyValue
    ? "error"
    : "warning";
  const duplicateKeySeverity: DiagnosticSeverity =
    mergedConfig.failOn.duplicateKey !== false ? "error" : "warning";
  const keyCollisionSeverity: DiagnosticSeverity =
    mergedConfig.failOn.keyCollision !== false ? "error" : "warning";
  const invalidIcuSeverity: DiagnosticSeverity =
    mergedConfig.failOn.invalidIcuSyntax ? "error" : "warning";
  const callsiteSeverity: DiagnosticSeverity =
    mergedConfig.failOn.callsiteInterpolation ? "error" : "warning";

  // 3. Unused, Duplicate Key, Key Collision, and Empty Value Checks across locales
  const orderedLocales = baseLocale
    ? [baseLocale, ...localeCodes.filter((c) => c !== baseLocale)]
    : localeCodes;

  const interpolationCache = new Map<string, InterpolationAnalysis>();
  const getCachedInterpolation = (val: string): InterpolationAnalysis => {
    const cached = interpolationCache.get(val);
    if (cached !== undefined) return cached;
    const analysis = analyzeInterpolation(val);
    interpolationCache.set(val, analysis);
    return analysis;
  };

  for (const localeCode of orderedLocales) {
    const loc = flattened[localeCode];
    if (!loc) continue;

    for (const dup of loc.duplicates) {
      if (
        matchesIgnorePatterns(
          dup.key,
          mergedConfig.ignoreKeys,
          mergedConfig.keySeparator
        )
      ) {
        continue;
      }
      diagnostics.push({
        type: "DUPLICATE_KEY",
        severity: duplicateKeySeverity,
        key: dup.key,
        locale: localeCode,
        message: `Duplicate key "${dup.key}" in locale "${localeCode}" overwrites an earlier entry.`,
        suggestion: `Remove or rename the duplicate "${dup.key}" property in ${dup.filePath}.`,
        confidence: "high",
        location: {
          filePath: dup.filePath,
          line: dup.line,
          column: dup.column,
        },
      });
    }

    for (const col of loc.collisions) {
      if (
        matchesIgnorePatterns(
          col.key,
          mergedConfig.ignoreKeys,
          mergedConfig.keySeparator
        )
      ) {
        continue;
      }
      const second = col.entries[1] ?? col.entries[0];
      if (!second) continue;
      const pathsDesc = col.entries
        .map((e) => `[${e.jsonPath.map((s) => JSON.stringify(s)).join(", ")}]`)
        .join(" vs ");
      diagnostics.push({
        type: "KEY_COLLISION",
        severity: keyCollisionSeverity,
        key: col.key,
        locale: localeCode,
        jsonPath: second.jsonPath,
        message: `Flattened key collision for "${col.key}" in locale "${localeCode}": distinct JSON paths ${pathsDesc} map to the same key.`,
        suggestion:
          "Use either literal-dot keys OR nested objects consistently so paths remain unambiguous.",
        confidence: "high",
        location: {
          filePath: second.filePath,
          line: second.line,
          column: second.column,
        },
      });
    }

    for (const entry of loc.allEntries) {
      const key = entry.key;
      const isIgnored = matchesIgnorePatterns(
        key,
        mergedConfig.ignoreKeys,
        mergedConfig.keySeparator
      );

      if (!isIgnored) {
        const interpAnalysis = getCachedInterpolation(entry.value);
        if (interpAnalysis.syntaxErrors.length > 0) {
          diagnostics.push({
            type: "INVALID_ICU_SYNTAX",
            severity: invalidIcuSeverity,
            key,
            locale: localeCode,
            jsonPath: entry.jsonPath,
            message: `Invalid interpolation/ICU syntax in "${key}" (${localeCode}): ${interpAnalysis.syntaxErrors[0]}.`,
            suggestion:
              "Fix unbalanced braces, escape literal braces with '{' or \\{, or add the missing 'other' branch.",
            confidence: "high",
            location: {
              filePath: entry.filePath,
              line: entry.line,
              column: entry.column,
            },
          });
        }
      }

      if (!isIgnored && entry.value.trim().length === 0) {
        diagnostics.push({
          type: "EMPTY_VALUE",
          severity: emptyValueSeverity,
          key,
          locale: localeCode,
          jsonPath: entry.jsonPath,
          message: `Key "${key}" in locale "${localeCode}" has an empty translation value.`,
          suggestion: `Provide a non-empty translation string for "${key}" in "${localeCode}".`,
          confidence: "high",
          location: {
            filePath: entry.filePath,
            line: entry.line,
            column: entry.column,
          },
        });
      }

      if (
        isKeyUsedOrProtected(
          key,
          usedKeys,
          protectedContextKeys,
          dynamicPrefixes,
          mergedConfig.ignoreKeys,
          mergedConfig.keySeparator
        )
      ) {
        continue;
      }

      diagnostics.push({
        type: "UNUSED_KEY",
        severity: unusedSeverity,
        key,
        locale: localeCode,
        jsonPath: entry.jsonPath,
        message: `Key "${key}" in locale "${localeCode}" is never referenced in source code.`,
        suggestion: `Remove "${key}" with "i18n-ast-lint fix --dry-run" or add it to ignoreKeys if referenced dynamically.`,
        confidence: dynamicPrefixes.length > 0 ? "medium" : "high",
        location: {
          filePath: entry.filePath,
          line: entry.line,
          column: entry.column,
        },
      });
    }
  }

  // 4. Missing Check
  if (baseLocale && baseFlattened) {
    // 4a. Check static keys referenced in source code but missing from baseLocale
    for (const usedKey of usedKeys) {
      if (
        matchesIgnorePatterns(
          usedKey,
          mergedConfig.ignoreKeys,
          mergedConfig.keySeparator
        )
      ) {
        continue;
      }
      const existsDirectly = Object.prototype.hasOwnProperty.call(
        baseValues,
        usedKey
      );
      const existsAsPlural = hasPluralVariantsInLocale(usedKey, baseValues);
      const existsAsSubtree =
        subtreeRefKeys.has(usedKey) &&
        hasSubtreeInLocale(usedKey, baseValues, mergedConfig.keySeparator);
      if (!existsDirectly && !existsAsPlural && !existsAsSubtree) {
        const loc = firstKeyLocation.get(usedKey);
        diagnostics.push({
          type: "MISSING_KEY",
          severity: missingSeverity,
          key: usedKey,
          locale: baseLocale,
          message: `Key "${usedKey}" is referenced in source code but missing from base locale "${baseLocale}".`,
          suggestion: `Add "${usedKey}" to your "${baseLocale}" locale file(s).`,
          confidence: "high",
          location: loc,
        });
      }
    }

    // 4b. Check keys present in baseLocale that are missing from target locales
    const targetLocales = localeCodes.filter((code) => code !== baseLocale);
    for (const targetCode of targetLocales) {
      const targetFlattened = flattened[targetCode];
      if (!targetFlattened) continue;
      const targetValues = targetFlattened.values;

      for (const baseEntry of baseFlattened.allEntries) {
        const baseKey = baseEntry.key;
        if (
          matchesIgnorePatterns(
            baseKey,
            mergedConfig.ignoreKeys,
            mergedConfig.keySeparator
          )
        ) {
          continue;
        }
        const existsInTarget = Object.prototype.hasOwnProperty.call(
          targetValues,
          baseKey
        );
        if (existsInTarget) continue;

        const pluralBase = stripPluralSuffix(baseKey);
        if (
          pluralBase &&
          !Object.prototype.hasOwnProperty.call(baseValues, pluralBase) &&
          hasPluralVariantsInLocale(pluralBase, targetValues) &&
          Object.prototype.hasOwnProperty.call(targetValues, baseKey)
        ) {
          continue;
        }

        diagnostics.push({
          type: "MISSING_KEY",
          severity: missingSeverity,
          key: baseKey,
          locale: targetCode,
          jsonPath: baseEntry.jsonPath,
          message: `Key "${baseKey}" is present in base locale "${baseLocale}" but missing in "${targetCode}".`,
          suggestion: `Run "i18n-ast-lint sync" or add "${baseKey}" to "${targetCode}".`,
          confidence: "high",
          location: {
            filePath: baseEntry.filePath,
            line: baseEntry.line,
            column: baseEntry.column,
          },
        });
      }
    }

    // 5. Interpolation Check between baseLocale and target locales
    const getBaseAnalysis = (k: string): InterpolationAnalysis => {
      const val = baseValues[k];
      if (val === undefined) return { vars: [], richTextTags: [], syntaxErrors: [] };
      return getCachedInterpolation(val);
    };
    const getBaseExpectedVars = (k: string): string[] => getBaseAnalysis(k).vars;

    const combineVarsAndTags = (analysis: InterpolationAnalysis): string[] => {
      if (analysis.richTextTags.length === 0) return analysis.vars;
      return [
        ...analysis.vars,
        ...analysis.richTextTags.map((tag) => `<${tag}>`),
      ].sort();
    };

    for (const targetCode of targetLocales) {
      const targetFlattened = flattened[targetCode];
      if (!targetFlattened) continue;

      for (const targetEntry of targetFlattened.allEntries) {
        const key = targetEntry.key;
        if (
          matchesIgnorePatterns(
            key,
            mergedConfig.ignoreKeys,
            mergedConfig.keySeparator
          )
        ) {
          continue;
        }
        if (!Object.prototype.hasOwnProperty.call(baseValues, key)) continue;

        const baseAnalysis = getBaseAnalysis(key);
        const targetAnalysis = getCachedInterpolation(targetEntry.value);
        const expectedVars = combineVarsAndTags(baseAnalysis);
        const actualVars = combineVarsAndTags(targetAnalysis);

        if (!arraysEqual(expectedVars, actualVars)) {
          diagnostics.push({
            type: "INTERPOLATION_MISMATCH",
            severity: mismatchSeverity,
            key,
            locale: targetCode,
            jsonPath: targetEntry.jsonPath,
            message: `Interpolation mismatch for "${key}" in locale "${targetCode}": expected [${expectedVars.join(", ")}] (from "${baseLocale}") but found [${actualVars.join(", ")}].`,
            suggestion: `Align placeholders in "${targetCode}" for "${key}" to [${expectedVars.join(", ")}].`,
            confidence: "high",
            expectedVars,
            actualVars,
            location: {
              filePath: targetEntry.filePath,
              line: targetEntry.line,
              column: targetEntry.column,
            },
          });
        }
      }
    }

    // 6. Call-site Interpolation Check against baseLocale placeholders
    const globalVars = new Set(
      (mergedConfig.globalInterpolationVars ?? [])
        .map((v) => v.trim())
        .filter(Boolean)
    );
    let pluralBaseIndex: Map<string, string[]> | undefined;
    const getExpectedVarsCached = (lookupKey: string): string[] => {
      if (Object.prototype.hasOwnProperty.call(baseValues, lookupKey)) {
        return getBaseExpectedVars(lookupKey);
      }
      if (!pluralBaseIndex) {
        pluralBaseIndex = new Map<string, string[]>();
        for (const baseKey of Object.keys(baseValues)) {
          const base = stripPluralSuffix(baseKey);
          if (base) {
            const list = pluralBaseIndex.get(base) ?? [];
            list.push(baseKey);
            pluralBaseIndex.set(base, list);
          }
        }
      }
      const variants = pluralBaseIndex.get(lookupKey);
      if (!variants || variants.length === 0) return [];
      const unionVars = new Set<string>();
      for (const vk of variants) {
        for (const v of getBaseExpectedVars(vk)) {
          unionVars.add(v);
        }
      }
      return Array.from(unionVars).sort();
    };

    for (const item of extractedKeys) {
      if (
        item.isUnresolved ||
        item.isDynamicPrefix ||
        item.isSubtreeRef ||
        !Array.isArray(item.providedVars) ||
        matchesIgnorePatterns(
          item.key,
          mergedConfig.ignoreKeys,
          mergedConfig.keySeparator
        )
      ) {
        continue;
      }

      const lookupKey =
        item.context &&
        item.context !== "*" &&
        Object.prototype.hasOwnProperty.call(
          baseValues,
          `${item.key}_${item.context}`
        )
          ? `${item.key}_${item.context}`
          : item.key;

      const expectedVars = getExpectedVarsCached(lookupKey);
      if (expectedVars.length === 0) continue;

      const providedSet = new Set(item.providedVars);
      const missingVars = expectedVars.filter((v) => {
        const root = v.split(".")[0] ?? v;
        if (globalVars.has(v) || globalVars.has(root)) {
          return false;
        }
        return !providedSet.has(v) && !providedSet.has(root);
      });

      if (missingVars.length > 0) {
        diagnostics.push({
          type: "CALLSITE_INTERPOLATION_MISMATCH",
          severity: callsiteSeverity,
          key: item.key,
          locale: baseLocale,
          message: `Call site for "${item.key}" is missing placeholder(s) [${missingVars.join(", ")}] required by "${baseLocale}".`,
          suggestion: `Pass { ${missingVars.join(", ")} } as interpolation variables at this call site.`,
          confidence: "medium",
          expectedVars,
          actualVars: item.providedVars,
          location: {
            filePath: item.filePath,
            line: item.line,
            column: item.column,
          },
        });
      }
    }
  }

  let unusedCount = 0;
  let missingCount = 0;
  let mismatchCount = 0;
  let dynamicCount = 0;
  let unresolvedCount = 0;
  let emptyValueCount = 0;
  let duplicateKeyCount = 0;
  let callsiteMismatchCount = 0;
  let keyCollisionCount = 0;
  let parseErrorCount = 0;
  let invalidIcuSyntaxCount = 0;

  for (const d of diagnostics) {
    switch (d.type) {
      case "UNUSED_KEY":
        unusedCount++;
        break;
      case "MISSING_KEY":
        missingCount++;
        break;
      case "INTERPOLATION_MISMATCH":
        mismatchCount++;
        break;
      case "DYNAMIC_KEY_DETECTED":
        dynamicCount++;
        break;
      case "UNRESOLVED_KEY":
        unresolvedCount++;
        break;
      case "EMPTY_VALUE":
        emptyValueCount++;
        break;
      case "DUPLICATE_KEY":
        duplicateKeyCount++;
        break;
      case "CALLSITE_INTERPOLATION_MISMATCH":
        callsiteMismatchCount++;
        break;
      case "KEY_COLLISION":
        keyCollisionCount++;
        break;
      case "PARSE_ERROR":
        parseErrorCount++;
        break;
      case "INVALID_ICU_SYNTAX":
        invalidIcuSyntaxCount++;
        break;
    }
  }

  const durationMs = meta?.durationMs ?? Math.max(0, Date.now() - startTime);

  return {
    summary: {
      totalFilesScanned: meta?.totalFilesScanned ?? countUniqueFiles(extractedKeys),
      totalKeysFound: extractedKeys.length,
      unusedCount,
      missingCount,
      mismatchCount,
      dynamicCount,
      unresolvedCount,
      emptyValueCount,
      duplicateKeyCount,
      callsiteMismatchCount,
      keyCollisionCount,
      parseErrorCount,
      invalidIcuSyntaxCount,
      durationMs,
    },
    diagnostics,
  };
}

function buildNormalizedFromSingle(
  flat: FlattenedLocale,
  filePath: string
): NormalizedLocaleData {
  const allEntries: NormalizedEntry[] = (
    flat.allEntries ??
    Object.entries(flat.entries).map(([key, e]) => ({
      ...e,
      key,
      pathId: JSON.stringify(e.jsonPath),
    }))
  ).map((r) => ({ ...r, filePath }));

  const entries: Record<string, NormalizedEntry> = Object.create(null) as Record<
    string,
    NormalizedEntry
  >;
  for (const [k, e] of Object.entries(flat.entries)) {
    entries[k] = {
      ...e,
      key: k,
      pathId: JSON.stringify(e.jsonPath),
      filePath,
    };
  }

  return {
    values: flat.values,
    entries,
    allEntries,
    duplicates: (flat.duplicates ?? []).map((d) => ({ ...d, filePath })),
    collisions: (flat.collisions ?? []).map((c) => ({
      key: c.key,
      entries: c.entries.map((e) => ({ ...e, filePath })),
    })),
  };
}

function buildNormalizedFromUnits(
  units: readonly LocaleFileUnit[],
  keySeparator: string
): NormalizedLocaleData {
  const values: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  const entries: Record<string, NormalizedEntry> = Object.create(null) as Record<
    string,
    NormalizedEntry
  >;
  const allEntries: NormalizedEntry[] = [];
  const duplicates: Array<DuplicateLocaleKey & { filePath: string }> = [];
  const collisionMap = new Map<
    string,
    Array<FlattenedLocaleEntry & { filePath: string }>
  >();
  const flatKeyToUnitPathId = new Map<string, string>();

  for (const unit of units) {
    const flat =
      unit.flattened ??
      flattenLocale(unit.rawContent, {
        keySeparator,
        filePath: unit.filePath,
      });

    const nsPrefix = unit.namespace ? `${unit.namespace}${keySeparator}` : "";
    const nsSegments = unit.namespace ? unit.namespace.split(keySeparator) : [];

    for (const dup of flat.duplicates ?? []) {
      duplicates.push({
        key: `${nsPrefix}${dup.key}`,
        line: dup.line,
        column: dup.column,
        filePath: unit.filePath,
      });
    }

    const records =
      flat.allEntries ??
      Object.entries(flat.entries).map(([key, e]) => ({
        ...e,
        key,
        pathId: JSON.stringify(e.jsonPath),
      }));

    for (const r of records) {
      const fullKey = `${nsPrefix}${r.key}`;
      const fullJsonPath = [...nsSegments, ...r.jsonPath];
      const fullPathId = `${unit.filePath}:${JSON.stringify(fullJsonPath)}`;
      const normalized: NormalizedEntry = {
        key: fullKey,
        value: r.value,
        jsonPath: fullJsonPath,
        pathId: fullPathId,
        line: r.line,
        column: r.column,
        filePath: unit.filePath,
      };
      allEntries.push(normalized);

      const existingPathId = flatKeyToUnitPathId.get(fullKey);
      if (existingPathId === undefined) {
        flatKeyToUnitPathId.set(fullKey, fullPathId);
        values[fullKey] = r.value;
        entries[fullKey] = normalized;
      } else if (existingPathId !== fullPathId) {
        let list = collisionMap.get(fullKey);
        if (!list) {
          const first = entries[fullKey]!;
          list = [
            {
              value: first.value,
              jsonPath: first.jsonPath,
              line: first.line,
              column: first.column,
              filePath: first.filePath,
            },
          ];
          collisionMap.set(fullKey, list);
        }
        list.push({
          value: normalized.value,
          jsonPath: normalized.jsonPath,
          line: normalized.line,
          column: normalized.column,
          filePath: normalized.filePath,
        });
      }
    }
  }

  const collisions: Array<{
    key: string;
    entries: Array<FlattenedLocaleEntry & { filePath: string }>;
  }> = [];
  for (const [key, list] of collisionMap.entries()) {
    collisions.push({ key, entries: list });
  }

  return {
    values,
    entries,
    allEntries,
    duplicates,
    collisions,
  };
}

function isKeyUsedOrProtected(
  key: string,
  usedKeys: ReadonlySet<string>,
  protectedContextKeys: ReadonlySet<string>,
  dynamicPrefixes: readonly string[],
  ignoreKeys: readonly string[],
  keySeparator: string
): boolean {
  if (usedKeys.has(key)) return true;
  if (protectedContextKeys.size > 0 && protectedContextKeys.has(key)) return true;

  let strippedKey: string | undefined | null = null;
  const getStripped = (): string | undefined => {
    if (strippedKey === null) {
      strippedKey = stripPluralSuffix(key);
    }
    return strippedKey;
  };

  if (usedKeys.size > 0) {
    const base = getStripped();
    if (base && usedKeys.has(base)) return true;
  }
  if (protectedContextKeys.size > 0) {
    const base = getStripped();
    if (base && protectedContextKeys.has(base)) return true;
  }

  if (dynamicPrefixes.length > 0) {
    for (const prefix of dynamicPrefixes) {
      if (key.startsWith(prefix)) {
        return true;
      }
      const base = getStripped();
      if (base && base.startsWith(prefix)) {
        return true;
      }
    }
  }

  if (matchesIgnorePatterns(key, ignoreKeys, keySeparator)) {
    return true;
  }

  return false;
}

export function matchesIgnorePatterns(
  key: string,
  patterns: readonly string[],
  keySeparator = "."
): boolean {
  if (patterns.length === 0) return false;
  for (const pattern of patterns) {
    if (!pattern) continue;
    if (pattern === key) return true;
    if (pattern.endsWith("*")) {
      const prefix = pattern.slice(0, -1);
      if (key.startsWith(prefix)) return true;
    } else if (key.startsWith(`${pattern}${keySeparator}`)) {
      return true;
    }
  }
  return false;
}

function mergeConfig(partial?: Partial<LintConfig>): LintConfig {
  return {
    baseLocale: partial?.baseLocale ?? DEFAULT_LINT_CONFIG.baseLocale,
    localesDir: partial?.localesDir ?? DEFAULT_LINT_CONFIG.localesDir,
    srcDir: partial?.srcDir ?? DEFAULT_LINT_CONFIG.srcDir,
    namespaceSeparator:
      partial?.namespaceSeparator ?? DEFAULT_LINT_CONFIG.namespaceSeparator,
    keySeparator: partial?.keySeparator ?? DEFAULT_LINT_CONFIG.keySeparator,
    ignoreKeys: partial?.ignoreKeys ?? DEFAULT_LINT_CONFIG.ignoreKeys,
    typeAware: partial?.typeAware ?? DEFAULT_LINT_CONFIG.typeAware,
    tsconfigPath: partial?.tsconfigPath,
    maxUnionExpansion:
      partial?.maxUnionExpansion ?? DEFAULT_LINT_CONFIG.maxUnionExpansion,
    customHooks: partial?.customHooks ?? DEFAULT_LINT_CONFIG.customHooks,
    customFunctions: partial?.customFunctions ?? DEFAULT_LINT_CONFIG.customFunctions,
    globalInterpolationVars:
      partial?.globalInterpolationVars ?? DEFAULT_LINT_CONFIG.globalInterpolationVars,
    maxDeletions: partial?.maxDeletions,
    maxDeletionRatio: partial?.maxDeletionRatio,
    failOn: {
      unused: partial?.failOn?.unused ?? DEFAULT_LINT_CONFIG.failOn.unused,
      missing: partial?.failOn?.missing ?? DEFAULT_LINT_CONFIG.failOn.missing,
      interpolationMismatch:
        partial?.failOn?.interpolationMismatch ??
        DEFAULT_LINT_CONFIG.failOn.interpolationMismatch,
      emptyValue:
        partial?.failOn?.emptyValue ?? DEFAULT_LINT_CONFIG.failOn.emptyValue,
      duplicateKey:
        partial?.failOn?.duplicateKey ?? DEFAULT_LINT_CONFIG.failOn.duplicateKey,
      callsiteInterpolation:
        partial?.failOn?.callsiteInterpolation ??
        DEFAULT_LINT_CONFIG.failOn.callsiteInterpolation,
      keyCollision:
        partial?.failOn?.keyCollision ?? DEFAULT_LINT_CONFIG.failOn.keyCollision,
      parseError:
        partial?.failOn?.parseError ?? DEFAULT_LINT_CONFIG.failOn.parseError,
      invalidIcuSyntax:
        partial?.failOn?.invalidIcuSyntax ??
        DEFAULT_LINT_CONFIG.failOn.invalidIcuSyntax,
    },
  };
}

function resolveBaseLocale(
  configuredBase: string,
  availableLocales: readonly string[]
): string | undefined {
  if (availableLocales.length === 0) return undefined;
  if (availableLocales.includes(configuredBase)) return configuredBase;
  if (availableLocales.includes("en")) return "en";
  return availableLocales[0];
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function countUniqueFiles(keys: readonly ExtractedKey[]): number {
  const files = new Set<string>();
  for (const k of keys) {
    files.add(k.filePath);
  }
  return files.size;
}

function hasSubtreeInLocale(
  prefixKey: string,
  localeValues: Readonly<Record<string, string>>,
  keySeparator: string
): boolean {
  const prefix = `${prefixKey}${keySeparator}`;
  for (const key of Object.keys(localeValues)) {
    if (key.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}
