import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import ts from "typescript";
import type { ResolvedTypeValues, TypeResolver } from "@locale-lint/core";
import { ConfigError } from "./config.js";

const MAX_TYPE_DEPTH = 16;

/**
 * Phase-level execution profile for `--type-aware` checks.
 *
 * All phase `*Ms` fields are **exclusive** (non-overlapping) durations in milliseconds:
 * - `workspaceDiscoveryMs`: config resolution and source/locale file discovery.
 * - `tsconfigDiscoveryMs`, `tsconfigParseMs`, `projectReferencesMs`, `rootFileCollectionMs`,
 *   `createProgramMs`, `getTypeCheckerMs`: TypeScript project & program setup phases.
 * - `astScanMs`: AST walking and key extraction *excluding* `typeQueryMs`.
 * - `typeQueryMs`: TypeChecker queries and program-scoped cache lookups during AST scanning.
 * - `localeAnalysisMs`: locale flattening, diffing, interpolation checks, and diagnostic building.
 * - `reportGenMs`: actual report serialization/formatting time; omitted when no formatter ran.
 * - `totalMs`: inclusive end-to-end wall time of `runCheck` (including report formatting when requested).
 */
export interface TypeAwareProfile {
  timingMode: "exclusive";
  workspaceDiscoveryMs: number;
  tsconfigDiscoveryMs: number;
  tsconfigParseMs: number;
  projectReferencesMs: number;
  rootFileCollectionMs: number;
  createProgramMs: number;
  getTypeCheckerMs: number;
  typeQueryMs: number;
  astScanMs: number;
  localeAnalysisMs: number;
  reportGenMs?: number;
  totalMs: number;
  projectProgramCount: number;
  rootFileCount: number;
  programSourceFileCount: number;
  typeQueryCount: number;
  cacheHits: number;
  cacheMisses: number;
  heapUsedBytes: number;
  rssBytes: number;
}

export interface CreateTypeResolverOptions {
  narrowRoots?: boolean;
  profile?: boolean;
}

export interface ProgramTypeResolverContext {
  resolver: TypeResolver;
  getSourceFile: (absolutePath: string) => ts.SourceFile | undefined;
  getProfile: () => TypeAwareProfile;
}

interface LoadedProjectConfig {
  tsconfigPath: string;
  projectDirKey: string;
  parsed: ts.ParsedCommandLine;
  fileKeys: Set<string>;
  ambientDtsFiles: string[];
}

interface ProjectRuntime {
  program: ts.Program;
  checker: ts.TypeChecker;
  exprCache: WeakMap<ts.Expression, ResolvedTypeValues>;
  topTypeCache: WeakMap<ts.Type, ResolvedTypeValues>;
  rootFileCount: number;
  programSourceFileCount: number;
}

function toPosixPath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

function normalizePathKey(filePath: string): string {
  const posixPath = toPosixPath(filePath);
  return process.platform === "win32" ? posixPath.toLowerCase() : posixPath;
}

function deduplicatePaths(paths: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    const posixPath = toPosixPath(p);
    const key = normalizePathKey(posixPath);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(posixPath);
    }
  }
  return out;
}

function cloneResolvedTypeValues(res: ResolvedTypeValues): ResolvedTypeValues {
  return {
    kind: res.kind,
    ...(res.values !== undefined ? { values: [...res.values] } : {}),
    ...(res.reason !== undefined ? { reason: res.reason } : {}),
    ...(res.isExternalType !== undefined
      ? { isExternalType: res.isExternalType }
      : {}),
  };
}

/**
 * Tier B cross-file TypeScript TypeChecker resolver (`ts.createProgram`).
 *
 * Supports:
 * - Standard single-`tsconfig.json` projects.
 * - Solution-style `tsconfig.json` with multiple `references` (creating isolated per-project
 *   `ts.Program` instances so conflicting `paths`, `baseUrl`, `moduleResolution`, and ambient `.d.ts`
 *   settings across referenced packages never overwrite or corrupt each other).
 * - Program-scoped `WeakMap` expression/type caching and `skipLibCheck: true` defaulting
 *   (respecting explicit `skipLibCheck: false`).
 */
export function createProgramTypeResolver(
  cwd: string,
  extraSourcePaths: readonly string[],
  tsconfigPath?: string,
  maxUnionExpansion = 64,
  options?: CreateTypeResolverOptions
): ProgramTypeResolverContext {
  const enableProfile = Boolean(options?.profile);

  const discoveryStart = enableProfile ? performance.now() : 0;
  let resolvedTsconfigPath: string | undefined;

  if (tsconfigPath) {
    const candidate = resolve(cwd, tsconfigPath);
    if (!existsSync(candidate)) {
      throw new ConfigError(
        `TypeScript config file not found: "${tsconfigPath}" (resolved to ${candidate})`
      );
    }
    resolvedTsconfigPath = candidate;
  } else {
    resolvedTsconfigPath = ts.findConfigFile(
      cwd,
      ts.sys.fileExists,
      "tsconfig.json"
    );
    if (!resolvedTsconfigPath) {
      throw new ConfigError(
        `Cannot enable --type-aware: no tsconfig.json found in "${cwd}" or its parent directories. Pass --tsconfig <path> to specify one.`
      );
    }
  }
  const tsconfigDiscoveryMs = enableProfile
    ? performance.now() - discoveryStart
    : 0;

  const parseStart = enableProfile ? performance.now() : 0;
  const rootParsed = loadParsedTsConfig(resolvedTsconfigPath);
  const tsconfigParseMs = enableProfile ? performance.now() - parseStart : 0;

  // Recursively load referenced projects without blindly merging incompatible compiler options
  const refsStart = enableProfile ? performance.now() : 0;
  const referencedProjects: LoadedProjectConfig[] = [];
  if (rootParsed.projectReferences && rootParsed.projectReferences.length > 0) {
    const visitedConfigs = new Set<string>([
      normalizePathKey(resolvedTsconfigPath),
    ]);
    collectReferencedProjects(
      rootParsed.projectReferences,
      visitedConfigs,
      referencedProjects
    );
  }
  const projectReferencesMs = enableProfile ? performance.now() - refsStart : 0;

  const rootCollectionStart = enableProfile ? performance.now() : 0;
  const useNarrowRoots =
    (options?.narrowRoots ?? true) && extraSourcePaths.length > 0;
  const normalizedExtraPaths = deduplicatePaths(extraSourcePaths);

  interface PlannedProgramSpec {
    parsed: ts.ParsedCommandLine;
    rootNames: string[];
    ownedPathKeys: Set<string>;
  }

  const plannedSpecs: PlannedProgramSpec[] = [];

  if (referencedProjects.length > 0) {
    // Partition discovered source files to their owning referenced project so each project
    // compiles with its own `paths`, `baseUrl`, `moduleResolution`, `jsx`, and `.d.ts` files.
    const extrasByProject = new Map<LoadedProjectConfig, string[]>();
    const unmatchedExtras: string[] = [];

    for (const extraPath of normalizedExtraPaths) {
      const owner = findOwningProject(extraPath, referencedProjects);
      if (owner) {
        const list = extrasByProject.get(owner) ?? [];
        list.push(extraPath);
        extrasByProject.set(owner, list);
      } else {
        unmatchedExtras.push(extraPath);
      }
    }

    for (const proj of referencedProjects) {
      const matchedExtras = extrasByProject.get(proj) ?? [];
      if (useNarrowRoots && matchedExtras.length === 0) {
        continue;
      }

      const rootNames = useNarrowRoots
        ? deduplicatePaths([...matchedExtras, ...proj.ambientDtsFiles])
        : deduplicatePaths([...proj.parsed.fileNames, ...matchedExtras]);

      if (rootNames.length === 0) continue;

      const ownedPathKeys = new Set<string>();
      for (const p of matchedExtras) ownedPathKeys.add(normalizePathKey(p));
      for (const k of proj.fileKeys) ownedPathKeys.add(k);

      plannedSpecs.push({
        parsed: proj.parsed,
        rootNames,
        ownedPathKeys,
      });
    }

    // Preserve root project fallback if root config itself owns files or unmatched sources remain
    if (
      unmatchedExtras.length > 0 ||
      plannedSpecs.length === 0 ||
      (!useNarrowRoots && rootParsed.fileNames.length > 0)
    ) {
      const rootAmbientDts = rootParsed.fileNames.filter((fn) =>
        fn.endsWith(".d.ts")
      );
      const fallbackRoots = useNarrowRoots
        ? deduplicatePaths([
            ...(unmatchedExtras.length > 0
              ? unmatchedExtras
              : normalizedExtraPaths),
            ...rootAmbientDts,
          ])
        : deduplicatePaths([...rootParsed.fileNames, ...unmatchedExtras]);

      if (fallbackRoots.length > 0) {
        const ownedPathKeys = new Set<string>();
        for (const p of unmatchedExtras) ownedPathKeys.add(normalizePathKey(p));
        for (const fn of rootParsed.fileNames) {
          ownedPathKeys.add(normalizePathKey(fn));
        }
        plannedSpecs.push({
          parsed: rootParsed,
          rootNames: fallbackRoots,
          ownedPathKeys,
        });
      }
    }
  } else {
    const rootAmbientDts = rootParsed.fileNames.filter((fn) =>
      fn.endsWith(".d.ts")
    );
    const rootNames = useNarrowRoots
      ? deduplicatePaths([...normalizedExtraPaths, ...rootAmbientDts])
      : deduplicatePaths([...rootParsed.fileNames, ...normalizedExtraPaths]);

    const ownedPathKeys = new Set<string>();
    for (const p of rootNames) ownedPathKeys.add(normalizePathKey(p));

    plannedSpecs.push({
      parsed: rootParsed,
      rootNames,
      ownedPathKeys,
    });
  }
  const rootFileCollectionMs = enableProfile
    ? performance.now() - rootCollectionStart
    : 0;

  let createProgramMs = 0;
  let getTypeCheckerMs = 0;
  let totalRootFileCount = 0;
  let totalProgramSourceFileCount = 0;

  const runtimes: ProjectRuntime[] = [];
  const pathKeyToRuntime = new Map<string, ProjectRuntime>();
  const sourceFileToRuntime = new WeakMap<ts.SourceFile, ProjectRuntime>();

  for (const spec of plannedSpecs) {
    const pStart = enableProfile ? performance.now() : 0;
    const program = ts.createProgram({
      rootNames: spec.rootNames,
      options: {
        ...spec.parsed.options,
        skipLibCheck: spec.parsed.options.skipLibCheck ?? true,
        noEmit: true,
      },
    });
    if (enableProfile) {
      createProgramMs += performance.now() - pStart;
    }

    const cStart = enableProfile ? performance.now() : 0;
    const checker = program.getTypeChecker();
    if (enableProfile) {
      getTypeCheckerMs += performance.now() - cStart;
    }

    const sourceFiles = program.getSourceFiles();
    const runtime: ProjectRuntime = {
      program,
      checker,
      exprCache: new WeakMap<ts.Expression, ResolvedTypeValues>(),
      topTypeCache: new WeakMap<ts.Type, ResolvedTypeValues>(),
      rootFileCount: spec.rootNames.length,
      programSourceFileCount: sourceFiles.length,
    };

    runtimes.push(runtime);
    totalRootFileCount += runtime.rootFileCount;
    totalProgramSourceFileCount += runtime.programSourceFileCount;

    for (const key of spec.ownedPathKeys) {
      if (!pathKeyToRuntime.has(key)) {
        pathKeyToRuntime.set(key, runtime);
      }
    }
    for (const sf of sourceFiles) {
      sourceFileToRuntime.set(sf, runtime);
    }
  }

  let typeQueryMs = 0;
  let typeQueryCount = 0;
  let cacheHits = 0;
  let cacheMisses = 0;

  const resolver: TypeResolver = {
    resolveExpressionValues(
      node: ts.Expression,
      sourceFile: ts.SourceFile
    ): ResolvedTypeValues {
      const qStart = enableProfile ? performance.now() : 0;
      typeQueryCount++;

      const runtime = sourceFileToRuntime.get(sourceFile) ?? runtimes[0];
      if (!runtime) {
        if (enableProfile) typeQueryMs += performance.now() - qStart;
        return { kind: "wide", reason: "no TypeScript program available" };
      }

      const cachedExpr = runtime.exprCache.get(node);
      if (cachedExpr !== undefined) {
        cacheHits++;
        if (enableProfile) typeQueryMs += performance.now() - qStart;
        return cloneResolvedTypeValues(cachedExpr);
      }

      const expr = unwrapParensOnly(node);
      if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
        const res: ResolvedTypeValues = { kind: "finite", values: [expr.text] };
        runtime.exprCache.set(node, res);
        cacheMisses++;
        if (enableProfile) typeQueryMs += performance.now() - qStart;
        return cloneResolvedTypeValues(res);
      }
      if (ts.isNumericLiteral(expr)) {
        const res: ResolvedTypeValues = { kind: "finite", values: [expr.text] };
        runtime.exprCache.set(node, res);
        cacheMisses++;
        if (enableProfile) typeQueryMs += performance.now() - qStart;
        return cloneResolvedTypeValues(res);
      }

      // Preserve `as` / `satisfies` assertions by calling getTypeAtLocation on `node` itself
      const type = runtime.checker.getTypeAtLocation(node);
      const cachedType = runtime.topTypeCache.get(type);
      if (cachedType !== undefined) {
        runtime.exprCache.set(node, cachedType);
        cacheHits++;
        if (enableProfile) typeQueryMs += performance.now() - qStart;
        return cloneResolvedTypeValues(cachedType);
      }

      cacheMisses++;
      const computed = extractFiniteTypeValues(
        type,
        runtime.checker,
        maxUnionExpansion,
        new Set(),
        0
      );
      runtime.topTypeCache.set(type, computed);
      runtime.exprCache.set(node, computed);
      if (enableProfile) typeQueryMs += performance.now() - qStart;
      return cloneResolvedTypeValues(computed);
    },
  };

  const getSourceFile = (absolutePath: string): ts.SourceFile | undefined => {
    const posixPath = toPosixPath(absolutePath);
    const key = normalizePathKey(posixPath);
    const owner = pathKeyToRuntime.get(key);
    if (owner) {
      const sf =
        owner.program.getSourceFile(absolutePath) ??
        owner.program.getSourceFile(posixPath);
      if (sf) return sf;
    }
    for (const rt of runtimes) {
      const sf =
        rt.program.getSourceFile(absolutePath) ??
        rt.program.getSourceFile(posixPath);
      if (sf) return sf;
    }
    return undefined;
  };

  const getProfile = (): TypeAwareProfile => {
    const mem = process.memoryUsage();
    return {
      timingMode: "exclusive",
      workspaceDiscoveryMs: 0,
      tsconfigDiscoveryMs: +tsconfigDiscoveryMs.toFixed(2),
      tsconfigParseMs: +tsconfigParseMs.toFixed(2),
      projectReferencesMs: +projectReferencesMs.toFixed(2),
      rootFileCollectionMs: +rootFileCollectionMs.toFixed(2),
      createProgramMs: +createProgramMs.toFixed(2),
      getTypeCheckerMs: +getTypeCheckerMs.toFixed(2),
      typeQueryMs: +typeQueryMs.toFixed(2),
      astScanMs: 0,
      localeAnalysisMs: 0,
      totalMs: 0,
      projectProgramCount: runtimes.length,
      rootFileCount: totalRootFileCount,
      programSourceFileCount: totalProgramSourceFileCount,
      typeQueryCount,
      cacheHits,
      cacheMisses,
      heapUsedBytes: mem.heapUsed,
      rssBytes: mem.rss,
    };
  };

  return { resolver, getSourceFile, getProfile };
}

function collectReferencedProjects(
  references: readonly ts.ProjectReference[],
  visitedConfigs: Set<string>,
  out: LoadedProjectConfig[]
): void {
  for (const ref of references) {
    const refTsconfig = ref.path.endsWith(".json")
      ? ref.path
      : resolve(ref.path, "tsconfig.json");
    const configKey = normalizePathKey(refTsconfig);
    if (visitedConfigs.has(configKey) || !existsSync(refTsconfig)) {
      continue;
    }
    visitedConfigs.add(configKey);

    try {
      const refParsed = loadParsedTsConfig(refTsconfig);
      const fileKeys = new Set<string>();
      const ambientDtsFiles: string[] = [];
      for (const fn of refParsed.fileNames) {
        fileKeys.add(normalizePathKey(fn));
        if (fn.endsWith(".d.ts")) {
          ambientDtsFiles.push(toPosixPath(fn));
        }
      }

      if (refParsed.fileNames.length > 0 || !refParsed.projectReferences?.length) {
        out.push({
          tsconfigPath: refTsconfig,
          projectDirKey: normalizePathKey(dirname(refTsconfig)),
          parsed: refParsed,
          fileKeys,
          ambientDtsFiles,
        });
      }

      if (refParsed.projectReferences && refParsed.projectReferences.length > 0) {
        collectReferencedProjects(
          refParsed.projectReferences,
          visitedConfigs,
          out
        );
      }
    } catch {
      // Ignore unparseable secondary project reference
    }
  }
}

function findOwningProject(
  posixFilePath: string,
  projects: readonly LoadedProjectConfig[]
): LoadedProjectConfig | undefined {
  const fileKey = normalizePathKey(posixFilePath);

  // 1. Prefer exact membership in a project's parsed file list (deepest dir wins on overlap)
  let exactMatch: LoadedProjectConfig | undefined;
  for (const proj of projects) {
    if (proj.fileKeys.has(fileKey)) {
      if (
        !exactMatch ||
        proj.projectDirKey.length > exactMatch.projectDirKey.length
      ) {
        exactMatch = proj;
      }
    }
  }
  if (exactMatch) return exactMatch;

  // 2. Fallback to deepest project directory ancestor
  let dirMatch: LoadedProjectConfig | undefined;
  for (const proj of projects) {
    const prefix = proj.projectDirKey.endsWith("/")
      ? proj.projectDirKey
      : `${proj.projectDirKey}/`;
    if (fileKey.startsWith(prefix)) {
      if (
        !dirMatch ||
        proj.projectDirKey.length > dirMatch.projectDirKey.length
      ) {
        dirMatch = proj;
      }
    }
  }
  return dirMatch;
}

function loadParsedTsConfig(tsconfigFilePath: string): ts.ParsedCommandLine {
  const configRead = ts.readConfigFile(tsconfigFilePath, ts.sys.readFile);
  if (configRead.error) {
    const msg = ts.flattenDiagnosticMessageText(configRead.error.messageText, "\n");
    throw new ConfigError(
      `Failed to read tsconfig "${tsconfigFilePath}": ${msg}`
    );
  }

  const parsed = ts.parseJsonConfigFileContent(
    configRead.config,
    ts.sys,
    dirname(tsconfigFilePath)
  );

  // Allow empty-input check (18003) for solution-style tsconfigs with references
  const nonEmptyErrors = parsed.errors.filter((e) => e.code !== 18003);
  if (nonEmptyErrors.length > 0 && nonEmptyErrors[0]) {
    const msg = ts.flattenDiagnosticMessageText(nonEmptyErrors[0].messageText, "\n");
    throw new ConfigError(
      `Invalid tsconfig "${tsconfigFilePath}": ${msg}`
    );
  }

  return parsed;
}

function extractFiniteTypeValues(
  rawType: ts.Type,
  checker: ts.TypeChecker,
  maxUnionExpansion: number,
  visited: Set<ts.Type>,
  depth: number
): ResolvedTypeValues {
  if (depth > MAX_TYPE_DEPTH) {
    return { kind: "wide", reason: `max type depth (${MAX_TYPE_DEPTH}) exceeded` };
  }

  let type = rawType;

  if (visited.has(type)) {
    return { kind: "wide", reason: "recursive type" };
  }
  const nextVisited = new Set(visited);
  nextVisited.add(type);

  // Unwrap generic type parameters or deferred conditional/indexed types via base constraint
  if (
    (type.flags &
      (ts.TypeFlags.TypeParameter |
        ts.TypeFlags.Conditional |
        ts.TypeFlags.IndexedAccess |
        ts.TypeFlags.Substitution)) !==
    0
  ) {
    const constraint = checker.getBaseConstraintOfType(type);
    if (!constraint) {
      return { kind: "wide", reason: "unconstrained generic or deferred type" };
    }
    type = constraint;
  }

  // `boolean` is modeled in TS as `true | false` union with TypeFlags.Boolean; treat wide unless literal
  if ((type.flags & ts.TypeFlags.Boolean) !== 0) {
    return { kind: "wide", reason: 'widened type "boolean"' };
  }

  if (type.isStringLiteral()) {
    return { kind: "finite", values: [type.value] };
  }

  if (type.isNumberLiteral()) {
    return { kind: "finite", values: [String(type.value)] };
  }

  if ((type.flags & ts.TypeFlags.TemplateLiteral) !== 0) {
    const tmpl = type as ts.TemplateLiteralType;
    let combos: string[] = [tmpl.texts[0] ?? ""];
    for (let i = 0; i < tmpl.types.length; i++) {
      const subType = tmpl.types[i];
      if (!subType) {
        return { kind: "wide", reason: "invalid template literal type" };
      }
      const subRes = extractFiniteTypeValues(
        subType,
        checker,
        maxUnionExpansion,
        nextVisited,
        depth + 1
      );
      if (subRes.kind === "wide" || !subRes.values || subRes.values.length === 0) {
        return {
          kind: "wide",
          reason: subRes.reason ?? "widened template literal type",
        };
      }
      const next: string[] = [];
      const tail = tmpl.texts[i + 1] ?? "";
      for (const prefix of combos) {
        for (const val of subRes.values) {
          next.push(`${prefix}${val}${tail}`);
          if (next.length > maxUnionExpansion) {
            return {
              kind: "wide",
              reason: `union exceeds maxUnionExpansion (${maxUnionExpansion})`,
            };
          }
        }
      }
      combos = next;
    }
    return { kind: "finite", values: combos };
  }

  if (type.isUnion()) {
    const values: string[] = [];
    const seen = new Set<string>();

    for (const member of type.types) {
      if (
        (member.flags &
          (ts.TypeFlags.Undefined |
            ts.TypeFlags.Null |
            ts.TypeFlags.Void |
            ts.TypeFlags.Never)) !==
        0
      ) {
        continue;
      }

      const sub = extractFiniteTypeValues(
        member,
        checker,
        maxUnionExpansion,
        nextVisited,
        depth + 1
      );
      if (sub.kind === "wide" || !sub.values) {
        return sub;
      }
      for (const v of sub.values) {
        if (!seen.has(v)) {
          seen.add(v);
          values.push(v);
          if (values.length > maxUnionExpansion) {
            return {
              kind: "wide",
              reason: `union exceeds maxUnionExpansion (${maxUnionExpansion})`,
            };
          }
        }
      }
    }

    return values.length > 0
      ? { kind: "finite", values }
      : { kind: "wide", reason: "union contains only nullish members" };
  }

  return {
    kind: "wide",
    reason: `widened type "${checker.typeToString(type)}"`,
  };
}

function unwrapParensOnly(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}
