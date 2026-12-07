import ts from "typescript";
import type { ExtractedKey, ScanOptions, SourceParseError } from "../types.js";
import {
  extractAllFromJsxElement,
  extractFromCallExpression,
  normalizeScannerOptions,
} from "./extractors.js";
import { LocalTypeResolver } from "./local-types.js";
import { ScopeTracker } from "./scope.js";
import { extractFileDirectives } from "./suppressions.js";

const SK = ts.SyntaxKind;
const NF = ts.NodeFlags;
const forEachChild = ts.forEachChild;

export interface DetailedScanResult {
  keys: ExtractedKey[];
  parseErrors: SourceParseError[];
}

/**
 * Infers TypeScript `ScriptKind` from a file path extension.
 * Defaults to `ts.ScriptKind.TSX` if unknown.
 */
export function inferScriptKind(filePath: string): ts.ScriptKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) {
    return ts.ScriptKind.TS;
  }
  if (lower.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TSX;
}

function isFunctionScopeBoundary(node: ts.Node): boolean {
  switch (node.kind) {
    case SK.FunctionDeclaration:
    case SK.ArrowFunction:
    case SK.FunctionExpression:
    case SK.MethodDeclaration:
    case SK.Constructor:
    case SK.GetAccessor:
    case SK.SetAccessor:
      return true;
    default:
      return false;
  }
}

function isBlockScopeBoundary(node: ts.Node): boolean {
  switch (node.kind) {
    case SK.Block:
    case SK.CatchClause:
    case SK.ForStatement:
    case SK.ForInStatement:
    case SK.ForOfStatement:
    case SK.CaseClause:
    case SK.DefaultClause:
    case SK.ModuleBlock:
      return true;
    default:
      return false;
  }
}

/**
 * Extracts syntactic parse errors reported by the TypeScript parser (`parseDiagnostics`)
 * on a `ts.SourceFile`.
 */
export function extractSourceParseErrors(
  sourceFile: ts.SourceFile,
  filePath: string
): SourceParseError[] {
  const internalSf = sourceFile as ts.SourceFile & {
    parseDiagnostics?: readonly ts.DiagnosticWithLocation[];
  };
  const diagnostics = internalSf.parseDiagnostics;
  if (!diagnostics || diagnostics.length === 0) {
    return [];
  }

  return diagnostics.map((diag) => {
    const start = diag.start ?? 0;
    const pos = sourceFile.getLineAndCharacterOfPosition(start);
    return {
      filePath,
      message: ts.flattenDiagnosticMessageText(diag.messageText, " "),
      line: pos.line + 1,
      column: pos.character + 1,
    };
  });
}

/**
 * Scans an existing `ts.SourceFile` and returns both extracted keys and any parser syntax errors.
 */
export function scanSourceFileDetailed(
  sourceFile: ts.SourceFile,
  filePath: string,
  options?: ScanOptions
): DetailedScanResult {
  const resolvedOptions = normalizeScannerOptions(options);
  if (!resolvedOptions.typeResolver) {
    resolvedOptions.typeResolver = new LocalTypeResolver(
      sourceFile,
      resolvedOptions.maxUnionExpansion
    );
  }

  const directives = extractFileDirectives(sourceFile);
  const scope = new ScopeTracker(
    resolvedOptions.customHooks,
    resolvedOptions.customFunctions
  );
  const extracted: ExtractedKey[] = [];
  const parseErrors = extractSourceParseErrors(sourceFile, filePath);

  for (const prot of directives.protectedPrefixes) {
    extracted.push({
      key: prot.prefix,
      rawKey: prot.prefix,
      isDynamicPrefix: true,
      filePath,
      line: prot.line,
      column: prot.column,
    });
  }

  function visit(node: ts.Node): void {
    const kind = node.kind;
    switch (kind) {
      case SK.Identifier:
      case SK.StringLiteral:
      case SK.NoSubstitutionTemplateLiteral:
      case SK.NumericLiteral:
      case SK.JsxText:
      case SK.TrueKeyword:
      case SK.FalseKeyword:
      case SK.NullKeyword:
      case SK.ThisKeyword:
      case SK.SuperKeyword:
        return;
    }

    if (kind === SK.FunctionDeclaration || kind === SK.ClassDeclaration) {
      scope.inspectDeclarationShadowing(
        node as ts.FunctionDeclaration | ts.ClassDeclaration
      );
    }

    const isFnScope = isFunctionScopeBoundary(node);
    const isBlkScope = !isFnScope && isBlockScopeBoundary(node);
    const pushedScope = isFnScope || isBlkScope;

    if (pushedScope) {
      scope.pushScope(isFnScope);
    }

    if (isFnScope) {
      scope.inspectFunctionLikeParameters(node as ts.SignatureDeclaration);
    } else if (kind === SK.CatchClause) {
      scope.inspectCatchClause(node as ts.CatchClause);
    } else if (
      kind === SK.ForStatement ||
      kind === SK.ForInStatement ||
      kind === SK.ForOfStatement
    ) {
      scope.inspectForLoopInitializer(
        (node as ts.ForStatement | ts.ForInStatement | ts.ForOfStatement)
          .initializer
      );
    }

    if (kind === SK.ImportDeclaration) {
      scope.inspectImportDeclaration(node as ts.ImportDeclaration);
    } else if (kind === SK.VariableDeclarationList) {
      const list = node as ts.VariableDeclarationList;
      const isVar = (list.flags & (NF.Const | NF.Let)) === 0;
      for (const decl of list.declarations) {
        scope.inspectVariableDeclaration(decl, isVar);
      }
    } else if (kind === SK.CallExpression) {
      const hits = extractFromCallExpression(
        node as ts.CallExpression,
        sourceFile,
        filePath,
        scope,
        resolvedOptions
      );
      if (hits.length > 0) {
        for (const h of hits) {
          if (!directives.disabledLines.has(h.line)) {
            extracted.push(h);
          }
        }
      }
    } else if (
      kind === SK.JsxOpeningElement ||
      kind === SK.JsxSelfClosingElement
    ) {
      const hits = extractAllFromJsxElement(
        node as ts.JsxOpeningElement | ts.JsxSelfClosingElement,
        sourceFile,
        filePath,
        scope,
        resolvedOptions
      );
      for (const hit of hits) {
        if (!directives.disabledLines.has(hit.line)) {
          extracted.push(hit);
        }
      }
    }

    forEachChild(node, visit);

    if (pushedScope) {
      scope.popScope();
    }
  }

  visit(sourceFile);
  return { keys: extracted, parseErrors };
}

/**
 * Scans an existing `ts.SourceFile` (e.g. from a `ts.Program` for `--type-aware` analysis)
 * and returns all extracted translation keys and dynamic prefixes.
 */
export function scanSourceFile(
  sourceFile: ts.SourceFile,
  filePath: string,
  options?: ScanOptions
): ExtractedKey[] {
  return scanSourceFileDetailed(sourceFile, filePath, options).keys;
}

/**
 * Scans a TypeScript/JavaScript/JSX/TSX source string and returns both extracted keys
 * and any TypeScript syntactic parse errors.
 */
export function scanSourceDetailed(
  code: string,
  filePath: string,
  options?: ScanOptions
): DetailedScanResult {
  const scriptKind = inferScriptKind(filePath);
  const sourceFile = ts.createSourceFile(
    filePath,
    code,
    ts.ScriptTarget.Latest,
    false,
    scriptKind
  );

  return scanSourceFileDetailed(sourceFile, filePath, options);
}

/**
 * Scans a TypeScript/JavaScript/JSX/TSX source string using the TypeScript Compiler API
 * and returns all extracted translation keys and dynamic prefixes.
 */
export function scanSource(
  code: string,
  filePath: string,
  options?: ScanOptions
): ExtractedKey[] {
  return scanSourceDetailed(code, filePath, options).keys;
}
