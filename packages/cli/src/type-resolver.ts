import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import ts from "typescript";
import type { ResolvedTypeValues, TypeResolver } from "@locale-lint/core";
import { ConfigError } from "./config.js";

const MAX_TYPE_DEPTH = 16;

export interface ProgramTypeResolverContext {
  resolver: TypeResolver;
  getSourceFile: (absolutePath: string) => ts.SourceFile | undefined;
}

/**
 * Tier B cross-file TypeScript TypeChecker resolver (`ts.createProgram`).
 * Loads the project's `tsconfig.json` (including basic `references` support) and resolves
 * imported union types, path aliases, generic constraints, enums, conditional types,
 * template literal types, and cross-file `as const` key maps.
 */
export function createProgramTypeResolver(
  cwd: string,
  extraSourcePaths: readonly string[],
  tsconfigPath?: string,
  maxUnionExpansion = 64
): ProgramTypeResolverContext {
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

  const parsed = loadParsedTsConfig(resolvedTsconfigPath);
  const collectedFileNames = new Set<string>(parsed.fileNames);
  let mergedOptions: ts.CompilerOptions = { ...parsed.options };

  // Support solution-style tsconfig.json using `references` when root config lists no files
  if (parsed.projectReferences && parsed.projectReferences.length > 0) {
    for (const ref of parsed.projectReferences) {
      const refTsconfig = ref.path.endsWith(".json")
        ? ref.path
        : resolve(ref.path, "tsconfig.json");
      if (!existsSync(refTsconfig)) continue;
      try {
        const refParsed = loadParsedTsConfig(refTsconfig);
        for (const fn of refParsed.fileNames) {
          collectedFileNames.add(fn);
        }
        if (!mergedOptions.paths && refParsed.options.paths) {
          mergedOptions = {
            ...refParsed.options,
            ...mergedOptions,
          };
        }
      } catch {
        // Ignore unparseable secondary project reference
      }
    }
  }

  for (const extra of extraSourcePaths) {
    collectedFileNames.add(extra);
  }

  const program = ts.createProgram({
    rootNames: Array.from(collectedFileNames),
    options: {
      ...mergedOptions,
      noEmit: true,
    },
  });

  const checker = program.getTypeChecker();

  const resolver: TypeResolver = {
    resolveExpressionValues(
      node: ts.Expression,
      _sourceFile: ts.SourceFile
    ): ResolvedTypeValues {
      const expr = unwrapParensOnly(node);
      if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
        return { kind: "finite", values: [expr.text] };
      }
      if (ts.isNumericLiteral(expr)) {
        return { kind: "finite", values: [expr.text] };
      }

      // Preserve `as` / `satisfies` assertions by calling getTypeAtLocation on `node` itself
      const type = checker.getTypeAtLocation(node);
      return extractFiniteTypeValues(type, checker, maxUnionExpansion, new Set(), 0);
    },
  };

  const getSourceFile = (absolutePath: string): ts.SourceFile | undefined => {
    const direct = program.getSourceFile(absolutePath);
    if (direct) return direct;
    const posixPath = absolutePath.replace(/\\/g, "/");
    return program.getSourceFile(posixPath);
  };

  return { resolver, getSourceFile };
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
