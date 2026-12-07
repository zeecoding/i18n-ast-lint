import { readFile } from "node:fs/promises";
import { posix, relative, resolve } from "node:path";
import { glob } from "tinyglobby";
import {
  LocaleParseError,
  flattenLocale,
  type FlattenedLocale,
  type LintConfig,
  type LocaleFileUnit,
  type LocaleMap,
} from "@locale-lint/core";

export interface DiscoveredSourceFile {
  filePath: string;           // Relative POSIX path from cwd
  absolutePath: string;
  content: string;
}

export interface DiscoveredLocaleFile {
  locale: string;             // e.g. "en"
  namespace?: string;         // e.g. "auth" when located at public/locales/en/auth.json
  filePath: string;           // Relative POSIX path from cwd
  absolutePath: string;
  rawContent: string;
  flattened?: FlattenedLocale;
}

export interface DiscoveredWorkspace {
  sourceFiles: DiscoveredSourceFile[];
  localeFiles: DiscoveredLocaleFile[];
  localeMap: LocaleMap;
  localeFilePaths: Record<string, string>;
  localeFileUnits: Record<string, LocaleFileUnit[]>;
  inferredDefaultNamespace?: string;
}

const SOURCE_IGNORE_PATTERNS = [
  "**/node_modules/**",
  "**/.next/**",
  "**/dist/**",
  "**/build/**",
  "**/coverage/**",
  "**/*.d.ts",
  "**/*.test.{ts,tsx,js,jsx}",
  "**/*.spec.{ts,tsx,js,jsx}",
];

const FILE_READ_BATCH_SIZE = 64;

async function readFilesBatched(
  paths: readonly string[]
): Promise<string[]> {
  const results = new Array<string>(paths.length);
  for (let i = 0; i < paths.length; i += FILE_READ_BATCH_SIZE) {
    const end = Math.min(i + FILE_READ_BATCH_SIZE, paths.length);
    const chunk = paths.slice(i, end);
    const contents = await Promise.all(chunk.map((p) => readFile(p, "utf8")));
    for (let j = 0; j < contents.length; j++) {
      results[i + j] = contents[j]!;
    }
  }
  return results;
}

/**
 * Discovers all source files and locale JSON files in the project.
 * Tracks `{ locale, namespace?, filePath, rawContent, flattened }` for every locale file
 * so namespaced directories (e.g. `public/locales/en/auth.json`) work seamlessly
 * for `check`, `fix`, and `sync` without losing per-file line numbers or duplicate keys.
 */
export async function discoverWorkspaceFiles(
  cwd: string,
  config: LintConfig
): Promise<DiscoveredWorkspace> {
  // 1. Discover source files across all configured srcDirs
  const sourcePatterns = config.srcDir.map((dir) => {
    const clean = toPosixPath(dir).replace(/\/+$/, "");
    return `${clean}/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}`;
  });

  const matchedSources = await glob(sourcePatterns, {
    cwd,
    ignore: SOURCE_IGNORE_PATTERNS,
    onlyFiles: true,
  });
  matchedSources.sort();

  const sourceAbsPaths = matchedSources.map((rel) => resolve(cwd, toPosixPath(rel)));
  const sourceContents = await readFilesBatched(sourceAbsPaths);

  const sourceFiles: DiscoveredSourceFile[] = matchedSources.map((rel, idx) => ({
    filePath: toPosixPath(rel),
    absolutePath: sourceAbsPaths[idx]!,
    content: sourceContents[idx]!,
  }));

  // 2. Discover locale JSON files inside config.localesDir
  const localesRootAbs = resolve(cwd, config.localesDir);
  const matchedLocales = await glob(["**/*.json"], {
    cwd: localesRootAbs,
    onlyFiles: true,
  });
  matchedLocales.sort();

  const localeAbsPaths = matchedLocales.map((rel) =>
    resolve(localesRootAbs, toPosixPath(rel))
  );
  const localeRawContents = await readFilesBatched(localeAbsPaths);

  const localeFiles: DiscoveredLocaleFile[] = [];

  for (let i = 0; i < matchedLocales.length; i++) {
    const relInsideLocales = matchedLocales[i]!;
    const posixInside = toPosixPath(relInsideLocales);
    const segments = posixInside.split("/").filter(Boolean);
    if (segments.length === 0) continue;

    const abs = localeAbsPaths[i]!;
    const relFromCwd = toPosixPath(relative(cwd, abs));
    const rawContent = localeRawContents[i]!;

    // Validate JSON upfront and retain the FlattenedLocale so diff.ts doesn't re-flatten
    const flattened = flattenLocale(rawContent, {
      keySeparator: config.keySeparator,
      filePath: relFromCwd,
    });

    if (segments.length === 1) {
      // Flat locale file: e.g. locales/en.json
      const fileName = segments[0]!;
      const locale = fileName.slice(0, -".json".length);
      localeFiles.push({
        locale,
        filePath: relFromCwd,
        absolutePath: abs,
        rawContent,
        flattened,
      });
    } else {
      // Namespaced locale file: e.g. public/locales/en/auth.json or public/locales/en/dashboard/header.json
      const locale = segments[0]!;
      const nsParts = segments.slice(1);
      const lastIdx = nsParts.length - 1;
      nsParts[lastIdx] = nsParts[lastIdx]!.slice(0, -".json".length);
      const namespace = nsParts.join(config.keySeparator);

      localeFiles.push({
        locale,
        namespace,
        filePath: relFromCwd,
        absolutePath: abs,
        rawContent,
        flattened,
      });
    }
  }

  // 3. Build per-locale unit lists & compatibility LocaleMap
  const byLocale = new Map<string, DiscoveredLocaleFile[]>();
  for (const lf of localeFiles) {
    const list = byLocale.get(lf.locale) ?? [];
    list.push(lf);
    byLocale.set(lf.locale, list);
  }

  const localeMap: LocaleMap = {};
  const localeFilePaths: Record<string, string> = {};
  const localeFileUnits: Record<string, LocaleFileUnit[]> = {};

  for (const [locale, files] of byLocale.entries()) {
    localeFileUnits[locale] = files.map((f) => ({
      locale: f.locale,
      namespace: f.namespace,
      filePath: f.filePath,
      rawContent: f.rawContent,
      flattened: f.flattened,
    }));

    if (files.length === 1 && !files[0]!.namespace) {
      localeMap[locale] = files[0]!.rawContent;
      localeFilePaths[locale] = files[0]!.filePath;
    } else {
      const mergedRoot: Record<string, unknown> = {};
      for (const f of files) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(f.rawContent);
        } catch (err) {
          throw new LocaleParseError(
            err instanceof Error ? err.message : "Invalid JSON",
            0,
            f.filePath
          );
        }
        if (f.namespace) {
          setNestedNamespaceObject(
            mergedRoot,
            f.namespace.split(config.keySeparator),
            parsed
          );
        } else if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          Object.assign(mergedRoot, parsed);
        }
      }
      localeMap[locale] = JSON.stringify(mergedRoot, null, 2);
      localeFilePaths[locale] =
        files.length === 1
          ? files[0]!.filePath
          : `${toPosixPath(config.localesDir)}/${locale}`;
    }
  }

  const inferredDefaultNamespace = inferDefaultNamespace(
    localeFiles,
    sourceFiles
  );

  return {
    sourceFiles,
    localeFiles,
    localeMap,
    localeFilePaths,
    localeFileUnits,
    inferredDefaultNamespace,
  };
}

function inferDefaultNamespace(
  localeFiles: readonly DiscoveredLocaleFile[],
  sourceFiles: readonly DiscoveredSourceFile[]
): string | undefined {
  const hasUnnamespaced = localeFiles.some((f) => !f.namespace);
  if (hasUnnamespaced) {
    return undefined;
  }

  const namespaces = new Set<string>();
  for (const f of localeFiles) {
    if (f.namespace) {
      namespaces.add(f.namespace);
    }
  }

  if (namespaces.size === 0) {
    return undefined;
  }

  const defaultNsRegex = /\bdefaultNS\s*[:=]\s*["'`]([a-zA-Z0-9_.-]+)["'`]/;
  for (const sf of sourceFiles) {
    const match = defaultNsRegex.exec(sf.content);
    if (match?.[1] && namespaces.has(match[1])) {
      return match[1];
    }
  }

  if (namespaces.has("translation")) {
    return "translation";
  }
  if (namespaces.size === 1) {
    return Array.from(namespaces)[0];
  }
  if (namespaces.has("common")) {
    return "common";
  }

  return Array.from(namespaces).sort()[0];
}

/**
 * Given all unused key strings reported for a locale (e.g. `["auth.login", "common.save"]`)
 * and a specific `DiscoveredLocaleFile`, returns the local keys belonging to that file
 * with the file's `namespace` prefix stripped.
 */
export function resolveUnusedKeysForLocaleFile(
  unusedKeysForLocale: readonly string[],
  localeFile: DiscoveredLocaleFile,
  keySeparator = "."
): string[] {
  if (!localeFile.namespace) {
    return [...unusedKeysForLocale];
  }

  const prefix = `${localeFile.namespace}${keySeparator}`;
  const localKeys: string[] = [];

  for (const fullKey of unusedKeysForLocale) {
    if (fullKey.startsWith(prefix) && fullKey.length > prefix.length) {
      localKeys.push(fullKey.slice(prefix.length));
    }
  }

  return localKeys;
}

export interface LocalUnusedTarget {
  key: string;
  target: string | Array<string | number>;
}

/**
 * Maps `UNUSED_KEY` diagnostics for a locale onto a specific `DiscoveredLocaleFile`,
 * preserving exact `jsonPath` tuples (stripping namespace path segments) so colliding keys
 * are pruned unambiguously.
 */
export function resolveUnusedTargetsForLocaleFile(
  unusedDiagnosticsForLocale: ReadonlyArray<{
    key: string;
    jsonPath?: Array<string | number>;
    filePath?: string;
  }>,
  localeFile: DiscoveredLocaleFile,
  keySeparator = "."
): LocalUnusedTarget[] {
  const nsSegments = localeFile.namespace
    ? localeFile.namespace.split(keySeparator)
    : [];
  const prefix = localeFile.namespace
    ? `${localeFile.namespace}${keySeparator}`
    : "";

  const targets: LocalUnusedTarget[] = [];

  for (const diag of unusedDiagnosticsForLocale) {
    if (diag.filePath && diag.filePath !== localeFile.filePath) {
      continue;
    }

    let localKey = diag.key;
    if (prefix) {
      if (!diag.key.startsWith(prefix) || diag.key.length <= prefix.length) {
        continue;
      }
      localKey = diag.key.slice(prefix.length);
    }

    if (diag.jsonPath && diag.jsonPath.length > nsSegments.length) {
      let matchesNs = true;
      for (let i = 0; i < nsSegments.length; i++) {
        if (String(diag.jsonPath[i]) !== nsSegments[i]) {
          matchesNs = false;
          break;
        }
      }
      if (matchesNs) {
        targets.push({
          key: localKey,
          target: diag.jsonPath.slice(nsSegments.length),
        });
        continue;
      }
    }

    targets.push({ key: localKey, target: localKey });
  }

  return targets;
}

function setNestedNamespaceObject(
  target: Record<string, unknown>,
  pathSegments: readonly string[],
  value: unknown
): void {
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < pathSegments.length - 1; i++) {
    const seg = pathSegments[i]!;
    const existing = cursor[seg];
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      cursor[seg] = {};
    }
    cursor = cursor[seg] as Record<string, unknown>;
  }
  const leaf = pathSegments[pathSegments.length - 1];
  if (leaf) {
    cursor[leaf] = value;
  }
}

function toPosixPath(p: string): string {
  return p.split("\\").join(posix.sep);
}
