import ts from "typescript";
import type { ExtractedKey, ScanOptions, TypeResolver } from "../types.js";
import { combineNsAndKeyPrefix, type ScopeTracker } from "./scope.js";

export interface ResolvedScannerOptions {
  namespaceSeparator: ":" | ".";
  keySeparator: string;
  defaultNamespace?: string;
  typeResolver?: TypeResolver;
  maxUnionExpansion: number;
  customHooks: string[];
  customFunctions: string[];
}

const DEFAULT_MAX_UNION_EXPANSION = 64;

const NEXT_INTL_MEMBER_METHODS = new Set(["rich", "markup", "raw", "has"]);
const KNOWN_TRANSLATION_RECEIVERS = new Set([
  "i18n",
  "i18next",
  "props",
  "ctx",
  "context",
]);
const KNOWN_INTL_RECEIVERS = new Set([
  "intl",
  "props",
  "ctx",
  "context",
]);
const I18NEXT_RESERVED_OPTIONS = new Set([
  "ns",
  "defaultValue",
  "context",
  "keyPrefix",
  "lng",
  "fallbackLng",
  "returnObjects",
  "returnDetails",
  "returnNull",
  "returnEmptyString",
  "joinArrays",
  "postProcess",
  "interpolation",
  "skipInterpolation",
  "replace",
  "ordinal",
  "tDescription",
]);

export function normalizeScannerOptions(options?: ScanOptions): ResolvedScannerOptions {
  return {
    namespaceSeparator: options?.namespaceSeparator ?? ":",
    keySeparator: options?.keySeparator ?? ".",
    defaultNamespace: options?.defaultNamespace,
    typeResolver: options?.typeResolver,
    maxUnionExpansion: options?.maxUnionExpansion ?? DEFAULT_MAX_UNION_EXPANSION,
    customHooks: options?.customHooks ?? [],
    customFunctions: options?.customFunctions ?? [],
  };
}

/**
 * Resolves a raw key or prefix together with an explicit or scope-bound namespace and optional keyPrefix.
 */
export function resolveKeyWithNamespace(
  rawKey: string,
  hookNamespace: string | undefined,
  explicitNamespace: string | undefined,
  isDynamicPrefix: boolean,
  options: ResolvedScannerOptions,
  keyPrefix?: string
): string {
  const { namespaceSeparator, keySeparator, defaultNamespace } = options;

  // Check if rawKey contains an explicit namespace override like "common:save"
  if (namespaceSeparator === ":" && rawKey.includes(":")) {
    const colonIdx = rawKey.indexOf(":");
    const inlineNs = rawKey.slice(0, colonIdx).trim();
    const restKey = rawKey.slice(colonIdx + 1);
    if (inlineNs.length > 0) {
      return joinNamespaceAndKey(inlineNs, restKey, keySeparator, isDynamicPrefix);
    }
  }

  const baseNs = explicitNamespace ?? hookNamespace ?? defaultNamespace;
  const effectiveNs = combineNsAndKeyPrefix(baseNs, keyPrefix, keySeparator);
  if (effectiveNs && effectiveNs.length > 0) {
    return joinNamespaceAndKey(effectiveNs, rawKey, keySeparator, isDynamicPrefix);
  }

  return normalizeDynamicTail(rawKey, keySeparator, isDynamicPrefix);
}

function joinNamespaceAndKey(
  namespace: string,
  key: string,
  keySeparator: string,
  isDynamicPrefix: boolean
): string {
  const cleanNs = namespace.endsWith(keySeparator)
    ? namespace.slice(0, -keySeparator.length)
    : namespace;
  const cleanKey = key.startsWith(keySeparator) ? key.slice(keySeparator.length) : key;
  const combined = cleanKey.length > 0 ? `${cleanNs}${keySeparator}${cleanKey}` : cleanNs;
  return normalizeDynamicTail(combined, keySeparator, isDynamicPrefix);
}

function normalizeDynamicTail(
  key: string,
  keySeparator: string,
  isDynamicPrefix: boolean
): string {
  if (!isDynamicPrefix) return key;
  if (key.endsWith(":")) {
    return `${key.slice(0, -1)}${keySeparator}`;
  }
  return key;
}

/**
 * Extracts zero, one, or multiple translation keys from a `CallExpression`.
 */
export function extractFromCallExpression(
  node: ts.CallExpression,
  sourceFile: ts.SourceFile,
  filePath: string,
  scope: ScopeTracker,
  options: ResolvedScannerOptions
): ExtractedKey[] {
  const calleeMatch = matchTranslationCall(
    node.expression,
    scope,
    options.customFunctions
  );
  if (!calleeMatch) return [];

  if (calleeMatch.kind === "defineMessages") {
    return extractFromDefineMessagesCall(node, sourceFile, filePath, scope, options);
  }

  if (calleeMatch.kind === "formatMessage") {
    return extractFromFormatMessageCall(node, sourceFile, filePath, scope, options);
  }

  const firstArg = node.arguments[0];
  if (!firstArg) return [];

  // Guard against unimported/unbound bare `t(...)` calls with clearly non-key literals (e.g. `t(10, 20)`)
  if (calleeMatch.isBareFallback && isClearlyNonKeyArgument(firstArg)) {
    return [];
  }

  const secondArgInfo = inspectSecondArgOptions(node.arguments[1], scope);
  const effectiveKeyPrefix = secondArgInfo.keyPrefix ?? calleeMatch.keyPrefix;
  const explicitNs = secondArgInfo.ns;

  const resolvedCandidates = resolveKeyArgumentCandidates(
    firstArg,
    scope,
    sourceFile,
    options
  );

  if (resolvedCandidates.length === 0) {
    return [
      buildUnresolvedExtractedKey(
        firstArg,
        sourceFile,
        filePath,
        explicitNs ?? calleeMatch.namespace ?? options.defaultNamespace,
        effectiveKeyPrefix,
        options
      ),
    ];
  }

  const results: ExtractedKey[] = [];

  for (const candidate of resolvedCandidates) {
    if (candidate.isUnresolved) {
      results.push(
        buildUnresolvedExtractedKey(
          candidate.node,
          sourceFile,
          filePath,
          explicitNs ?? calleeMatch.namespace ?? options.defaultNamespace,
          effectiveKeyPrefix,
          options,
          candidate.rawKey,
          candidate.fallbackReason,
          candidate.fallbackExternalType
        )
      );
      continue;
    }

    const pos = sourceFile.getLineAndCharacterOfPosition(
      candidate.node.getStart(sourceFile)
    );
    const line = pos.line + 1;
    const column = pos.character + 1;

    const resolvedKey = resolveKeyWithNamespace(
      candidate.rawKey,
      calleeMatch.namespace,
      explicitNs,
      candidate.isDynamicPrefix,
      options,
      effectiveKeyPrefix
    );

    if (!resolvedKey) continue;

    const contextValue =
      !candidate.isDynamicPrefix && secondArgInfo.context
        ? secondArgInfo.context.isDynamic
          ? "*"
          : secondArgInfo.context.value
        : undefined;

    const isSubtreeRef =
      !candidate.isDynamicPrefix &&
      Boolean(calleeMatch.isRaw || secondArgInfo.returnObjects);

    const skipCallsite = Boolean(
      candidate.isDynamicPrefix ||
        calleeMatch.isHas ||
        calleeMatch.isRaw ||
        secondArgInfo.returnObjects
    );
    const providedVars = skipCallsite
      ? null
      : extractCallsiteProvidedVars(node.arguments[1], node.arguments[2]);

    results.push({
      key: resolvedKey,
      rawKey: candidate.rawKey,
      isDynamicPrefix: candidate.isDynamicPrefix,
      ...(candidate.resolvedFromUnion ? { resolvedFromUnion: true } : {}),
      ...(candidate.fallbackReason ? { fallbackReason: candidate.fallbackReason } : {}),
      ...(candidate.fallbackExternalType ? { fallbackExternalType: true } : {}),
      ...(isSubtreeRef ? { isSubtreeRef: true } : {}),
      ...(providedVars !== null ? { providedVars } : { providedVars: null }),
      ...(contextValue ? { context: contextValue } : {}),
      filePath,
      line,
      column,
    });
  }

  return results;
}

function buildUnresolvedExtractedKey(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  filePath: string,
  activeNs: string | undefined,
  keyPrefix: string | undefined,
  options: ResolvedScannerOptions,
  rawKeyOverride?: string,
  fallbackReason?: string,
  fallbackExternalType?: boolean
): ExtractedKey {
  const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  const line = pos.line + 1;
  const column = pos.character + 1;
  const rawExprText = rawKeyOverride ?? node.getText(sourceFile);
  const combinedNs = combineNsAndKeyPrefix(activeNs, keyPrefix, options.keySeparator);

  return {
    key: combinedNs ? `${combinedNs}${options.keySeparator}` : rawExprText,
    rawKey: rawExprText,
    isDynamicPrefix: Boolean(combinedNs),
    isUnresolved: true,
    ...(fallbackReason ? { fallbackReason } : {}),
    ...(fallbackExternalType ? { fallbackExternalType: true } : {}),
    filePath,
    line,
    column,
  };
}

interface CandidateKeyNode {
  rawKey: string;
  isDynamicPrefix: boolean;
  isUnresolved?: boolean;
  resolvedFromUnion?: boolean;
  fallbackReason?: string;
  fallbackExternalType?: boolean;
  node: ts.Node;
}

function resolveKeyArgumentCandidates(
  expr: ts.Expression,
  scope: ScopeTracker,
  sourceFile: ts.SourceFile,
  options: ResolvedScannerOptions
): CandidateKeyNode[] {
  const unwrapped = unwrapExpression(expr);

  if (
    ts.isStringLiteral(unwrapped) ||
    ts.isNoSubstitutionTemplateLiteral(unwrapped)
  ) {
    if (!unwrapped.text) return [];
    return [{ rawKey: unwrapped.text, isDynamicPrefix: false, node: unwrapped }];
  }

  if (ts.isTemplateExpression(unwrapped)) {
    return resolveTemplateCandidates(unwrapped, scope, sourceFile, options);
  }

  // Identifier lookup in lexical constants (`const k = 'menu.home'; t(k)`) or typed finite unions
  if (ts.isIdentifier(unwrapped)) {
    const constVal = scope.lookupConstant(unwrapped.text);
    if (constVal !== undefined) {
      return [{ rawKey: constVal, isDynamicPrefix: false, node: unwrapped }];
    }
    const typeRes = options.typeResolver?.resolveExpressionValues(unwrapped, sourceFile);
    if (
      typeRes?.kind === "finite" &&
      typeRes.values &&
      typeRes.values.length > 0 &&
      typeRes.values.length <= options.maxUnionExpansion
    ) {
      return typeRes.values
        .filter((v) => v.length > 0)
        .map((rawKey) => ({
          rawKey,
          isDynamicPrefix: false,
          resolvedFromUnion: true,
          node: unwrapped,
        }));
    }
    return [];
  }

  // Property access lookup (`const KEYS = { HOME: 'menu.home' }; t(KEYS.HOME)`, optional chaining `obj?.prop`)
  // or typed finite unions / cross-file constants
  if (ts.isPropertyAccessExpression(unwrapped)) {
    const flatPath = flattenPropertyAccessPath(unwrapped);
    if (flatPath) {
      const constVal = scope.lookupConstant(flatPath);
      if (constVal !== undefined) {
        return [{ rawKey: constVal, isDynamicPrefix: false, node: unwrapped }];
      }
    }
    const typeRes = options.typeResolver?.resolveExpressionValues(unwrapped, sourceFile);
    if (
      typeRes?.kind === "finite" &&
      typeRes.values &&
      typeRes.values.length > 0 &&
      typeRes.values.length <= options.maxUnionExpansion
    ) {
      return typeRes.values
        .filter((v) => v.length > 0)
        .map((rawKey) => ({
          rawKey,
          isDynamicPrefix: false,
          resolvedFromUnion: true,
          node: unwrapped,
        }));
    }
    return [];
  }

  // Computed property access (`KEYS["HOME"]` or `KEYS[status]`)
  if (ts.isElementAccessExpression(unwrapped)) {
    const argExpr = unwrapExpression(unwrapped.argumentExpression);
    if (
      ts.isStringLiteral(argExpr) ||
      ts.isNoSubstitutionTemplateLiteral(argExpr)
    ) {
      const flatBase = flattenPropertyAccessPath(unwrapped.expression);
      if (flatBase) {
        const constVal = scope.lookupConstant(`${flatBase}.${argExpr.text}`);
        if (constVal !== undefined) {
          return [{ rawKey: constVal, isDynamicPrefix: false, node: unwrapped }];
        }
      }
    }
    const typeRes = options.typeResolver?.resolveExpressionValues(unwrapped, sourceFile);
    if (
      typeRes?.kind === "finite" &&
      typeRes.values &&
      typeRes.values.length > 0 &&
      typeRes.values.length <= options.maxUnionExpansion
    ) {
      return typeRes.values
        .filter((v) => v.length > 0)
        .map((rawKey) => ({
          rawKey,
          isDynamicPrefix: false,
          resolvedFromUnion: true,
          node: unwrapped,
        }));
    }
    return [];
  }

  // Ternary expression (`t(isAdmin ? 'role.admin' : 'role.user')`)
  if (ts.isConditionalExpression(unwrapped)) {
    const left = resolveKeyArgumentCandidates(
      unwrapped.whenTrue,
      scope,
      sourceFile,
      options
    );
    const right = resolveKeyArgumentCandidates(
      unwrapped.whenFalse,
      scope,
      sourceFile,
      options
    );
    const results: CandidateKeyNode[] = [...left];
    if (left.length === 0) {
      results.push({
        rawKey: unwrapped.whenTrue.getText(sourceFile),
        isDynamicPrefix: false,
        isUnresolved: true,
        node: unwrapped.whenTrue,
      });
    }
    results.push(...right);
    if (right.length === 0) {
      results.push({
        rawKey: unwrapped.whenFalse.getText(sourceFile),
        isDynamicPrefix: false,
        isUnresolved: true,
        node: unwrapped.whenFalse,
      });
    }
    return results;
  }

  // Logical fallback expression (`t(customKey || 'default.key')` or `t(customKey ?? 'default.key')`)
  if (
    ts.isBinaryExpression(unwrapped) &&
    (unwrapped.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      unwrapped.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
  ) {
    const left = resolveKeyArgumentCandidates(unwrapped.left, scope, sourceFile, options);
    const right = resolveKeyArgumentCandidates(unwrapped.right, scope, sourceFile, options);
    const results: CandidateKeyNode[] = [...left];
    if (left.length === 0) {
      results.push({
        rawKey: unwrapped.left.getText(sourceFile),
        isDynamicPrefix: false,
        isUnresolved: true,
        node: unwrapped.left,
      });
    }
    results.push(...right);
    if (right.length === 0) {
      results.push({
        rawKey: unwrapped.right.getText(sourceFile),
        isDynamicPrefix: false,
        isUnresolved: true,
        node: unwrapped.right,
      });
    }
    return results;
  }

  // Binary '+' string concatenation (`t('auth.' + 'login')`, `t('status.' + order.status)`)
  if (
    ts.isBinaryExpression(unwrapped) &&
    unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    return resolvePlusConcatCandidates(unwrapped, scope, sourceFile, options);
  }

  // Fallback array (`t(['err.specific', 'err.generic'])`)
  if (ts.isArrayLiteralExpression(unwrapped)) {
    const items: CandidateKeyNode[] = [];
    for (const el of unwrapped.elements) {
      if (ts.isSpreadElement(el)) {
        items.push({
          rawKey: el.getText(sourceFile),
          isDynamicPrefix: false,
          isUnresolved: true,
          node: el,
        });
        continue;
      }
      const resolvedEl = resolveKeyArgumentCandidates(el, scope, sourceFile, options);
      if (resolvedEl.length === 0) {
        items.push({
          rawKey: el.getText(sourceFile),
          isDynamicPrefix: false,
          isUnresolved: true,
          node: el,
        });
      } else {
        items.push(...resolvedEl);
      }
    }
    return items;
  }

  return [];
}

function resolvePlusConcatCandidates(
  expr: ts.BinaryExpression,
  scope: ScopeTracker,
  sourceFile: ts.SourceFile,
  options: ResolvedScannerOptions
): CandidateKeyNode[] {
  const parts: ts.Expression[] = [];
  const collect = (node: ts.Expression): void => {
    const u = unwrapExpression(node);
    if (
      ts.isBinaryExpression(u) &&
      u.operatorToken.kind === ts.SyntaxKind.PlusToken
    ) {
      collect(u.left);
      collect(u.right);
    } else {
      parts.push(u);
    }
  };
  collect(expr);

  let leadingStatic = "";
  let sawDynamic = false;
  let usedTypeExpansion = false;
  let combinations: string[] = [""];

  for (const part of parts) {
    if (
      ts.isStringLiteral(part) ||
      ts.isNoSubstitutionTemplateLiteral(part) ||
      ts.isNumericLiteral(part)
    ) {
      if (!sawDynamic) {
        leadingStatic += part.text;
      }
      combinations = combinations.map((c) => `${c}${part.text}`);
      continue;
    }

    // Check constant scope first
    if (ts.isIdentifier(part)) {
      const constVal = scope.lookupConstant(part.text);
      if (constVal !== undefined) {
        if (!sawDynamic) {
          leadingStatic += constVal;
        }
        combinations = combinations.map((c) => `${c}${constVal}`);
        continue;
      }
    } else if (ts.isPropertyAccessExpression(part)) {
      const flatPath = flattenPropertyAccessPath(part);
      if (flatPath) {
        const constVal = scope.lookupConstant(flatPath);
        if (constVal !== undefined) {
          if (!sawDynamic) {
            leadingStatic += constVal;
          }
          combinations = combinations.map((c) => `${c}${constVal}`);
          continue;
        }
      }
    }

    sawDynamic = true;
    const resolved = options.typeResolver?.resolveExpressionValues(part, sourceFile);
    if (
      !resolved ||
      resolved.kind === "wide" ||
      !resolved.values ||
      resolved.values.length === 0
    ) {
      if (leadingStatic.length > 0) {
        return [
          {
            rawKey: leadingStatic,
            isDynamicPrefix: true,
            fallbackReason: resolved?.reason,
            fallbackExternalType: resolved?.isExternalType,
            node: expr,
          },
        ];
      }
      return [
        {
          rawKey: expr.getText(sourceFile),
          isDynamicPrefix: false,
          isUnresolved: true,
          fallbackReason: resolved?.reason,
          fallbackExternalType: resolved?.isExternalType,
          node: expr,
        },
      ];
    }

    usedTypeExpansion = true;
    const next: string[] = [];
    for (const prefix of combinations) {
      for (const val of resolved.values) {
        next.push(`${prefix}${val}`);
        if (next.length > options.maxUnionExpansion) {
          if (leadingStatic.length > 0) {
            return [
              {
                rawKey: leadingStatic,
                isDynamicPrefix: true,
                fallbackReason: `union expansion exceeds maxUnionExpansion (${options.maxUnionExpansion})`,
                node: expr,
              },
            ];
          }
          return [
            {
              rawKey: expr.getText(sourceFile),
              isDynamicPrefix: false,
              isUnresolved: true,
              fallbackReason: `union expansion exceeds maxUnionExpansion (${options.maxUnionExpansion})`,
              node: expr,
            },
          ];
        }
      }
    }
    combinations = next;
  }

  return combinations
    .filter((k) => k.length > 0)
    .map((rawKey) => ({
      rawKey,
      isDynamicPrefix: false,
      ...(usedTypeExpansion ? { resolvedFromUnion: true } : {}),
      node: expr,
    }));
}

function resolveTemplateCandidates(
  template: ts.TemplateExpression,
  scope: ScopeTracker,
  sourceFile: ts.SourceFile,
  options: ResolvedScannerOptions
): CandidateKeyNode[] {
  const headText = template.head.text;
  const resolver = options.typeResolver;

  let combinations: string[] = [headText];
  let leadingStatic = headText;
  let sawDynamic = false;
  let usedTypeExpansion = false;

  for (const span of template.templateSpans) {
    const spanExpr = unwrapExpression(span.expression);

    // First try constant lookup if leading/static
    let constSpanVal: string | undefined;
    if (ts.isIdentifier(spanExpr)) {
      constSpanVal = scope.lookupConstant(spanExpr.text);
    } else if (ts.isPropertyAccessExpression(spanExpr)) {
      const flat = flattenPropertyAccessPath(spanExpr);
      if (flat) constSpanVal = scope.lookupConstant(flat);
    }

    if (constSpanVal !== undefined) {
      if (!sawDynamic) {
        leadingStatic += constSpanVal + span.literal.text;
      }
      combinations = combinations.map((c) => `${c}${constSpanVal}${span.literal.text}`);
      continue;
    }

    sawDynamic = true;
    const resolved = resolver?.resolveExpressionValues(span.expression, sourceFile);
    if (
      !resolved ||
      resolved.kind === "wide" ||
      !resolved.values ||
      resolved.values.length === 0
    ) {
      if (leadingStatic.length > 0) {
        return [
          {
            rawKey: leadingStatic,
            isDynamicPrefix: true,
            fallbackReason: resolved?.reason,
            fallbackExternalType: resolved?.isExternalType,
            node: template,
          },
        ];
      }
      return [
        {
          rawKey: template.getText(sourceFile),
          isDynamicPrefix: false,
          isUnresolved: true,
          fallbackReason: resolved?.reason,
          fallbackExternalType: resolved?.isExternalType,
          node: template,
        },
      ];
    }

    usedTypeExpansion = true;
    const next: string[] = [];
    const literalTail = span.literal.text;
    for (const prefix of combinations) {
      for (const val of resolved.values) {
        next.push(`${prefix}${val}${literalTail}`);
        if (next.length > options.maxUnionExpansion) {
          if (leadingStatic.length > 0) {
            return [
              {
                rawKey: leadingStatic,
                isDynamicPrefix: true,
                fallbackReason: `union expansion exceeds maxUnionExpansion (${options.maxUnionExpansion})`,
                node: template,
              },
            ];
          }
          return [
            {
              rawKey: template.getText(sourceFile),
              isDynamicPrefix: false,
              isUnresolved: true,
              fallbackReason: `union expansion exceeds maxUnionExpansion (${options.maxUnionExpansion})`,
              node: template,
            },
          ];
        }
      }
    }
    combinations = next;
  }

  return combinations
    .filter((k) => k.length > 0)
    .map((rawKey) => ({
      rawKey,
      isDynamicPrefix: false,
      ...(usedTypeExpansion ? { resolvedFromUnion: true } : {}),
      node: template,
    }));
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function flattenPropertyAccessPath(expr: ts.Expression): string | undefined {
  if (ts.isIdentifier(expr)) {
    return expr.text;
  }
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) {
    const prefix = flattenPropertyAccessPath(expr.expression);
    return prefix ? `${prefix}.${expr.name.text}` : undefined;
  }
  return undefined;
}

function isClearlyNonKeyArgument(expr: ts.Expression): boolean {
  const u = unwrapExpression(expr);
  if (
    ts.isNumericLiteral(u) ||
    ts.isBigIntLiteral(u) ||
    u.kind === ts.SyntaxKind.TrueKeyword ||
    u.kind === ts.SyntaxKind.FalseKeyword ||
    u.kind === ts.SyntaxKind.NullKeyword ||
    ts.isObjectLiteralExpression(u) ||
    ts.isArrowFunction(u) ||
    ts.isFunctionExpression(u) ||
    ts.isClassExpression(u) ||
    ts.isNewExpression(u) ||
    ts.isRegularExpressionLiteral(u)
  ) {
    return true;
  }
  if (
    ts.isBinaryExpression(u) &&
    u.operatorToken.kind !== ts.SyntaxKind.PlusToken &&
    u.operatorToken.kind !== ts.SyntaxKind.BarBarToken &&
    u.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken
  ) {
    return true;
  }
  return false;
}

interface CalleeMatch {
  kind: "t" | "formatMessage" | "defineMessages";
  namespace?: string;
  keyPrefix?: string;
  isRaw?: boolean;
  isHas?: boolean;
  isBareFallback?: boolean;
}

function matchTranslationCall(
  expr: ts.Expression,
  scope: ScopeTracker,
  customFunctions: readonly string[] = []
): CalleeMatch | undefined {
  if (ts.isIdentifier(expr)) {
    const bound = scope.lookup(expr.text);
    if (bound) {
      if (bound.kind === "shadowed") {
        return undefined;
      }
      if (bound.kind === "t") {
        return {
          kind: "t",
          namespace: bound.namespace,
          keyPrefix: bound.keyPrefix,
        };
      }
      if (bound.kind === "formatMessage") {
        return { kind: "formatMessage" };
      }
    }

    const canonical = scope.resolveCanonicalFunctionName(expr);
    if (canonical === "defineMessages" || canonical === "defineMessage") {
      return { kind: "defineMessages" };
    }
    if (canonical === "t") {
      return { kind: "t" };
    }
    if (canonical === "formatMessage") {
      return { kind: "formatMessage" };
    }

    if (expr.text === "defineMessages" || expr.text === "defineMessage") {
      return { kind: "defineMessages" };
    }
    if (customFunctions.includes(expr.text)) {
      return { kind: "t" };
    }
    if (expr.text === "t") {
      return { kind: "t", isBareFallback: true };
    }
    if (expr.text === "formatMessage") {
      return { kind: "formatMessage" };
    }
    return undefined;
  }

  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) {
    const methodName = expr.name.text;

    if (methodName === "defineMessages" || methodName === "defineMessage") {
      return { kind: "defineMessages" };
    }

    // 1. next-intl member helpers: `t.rich('key')`, `t.markup('key')`, `t.raw('key')`, `t.has('key')`
    if (
      NEXT_INTL_MEMBER_METHODS.has(methodName) &&
      ts.isIdentifier(expr.expression)
    ) {
      const objName = expr.expression.text;
      const bound = scope.lookup(objName);
      if (bound) {
        if (bound.kind === "shadowed") return undefined;
        if (bound.kind === "t") {
          return {
            kind: "t",
            namespace: bound.namespace,
            keyPrefix: bound.keyPrefix,
            isRaw: methodName === "raw",
            isHas: methodName === "has",
          };
        }
        return undefined;
      }
      if (objName === "t" || customFunctions.includes(objName)) {
        return {
          kind: "t",
          isRaw: methodName === "raw",
          isHas: methodName === "has",
        };
      }
      return undefined;
    }

    // 2. `.t(...)` calls: ONLY match scope-tracked objects or known i18n receivers
    if (methodName === "t") {
      if (ts.isIdentifier(expr.expression)) {
        const objName = expr.expression.text;
        const bound = scope.lookup(objName);
        if (bound) {
          if (bound.kind === "shadowed") return undefined;
          if (bound.kind === "t") {
            return {
              kind: "t",
              namespace: bound.namespace,
              keyPrefix: bound.keyPrefix,
            };
          }
        }
        if (
          KNOWN_TRANSLATION_RECEIVERS.has(objName) ||
          scope.isKnownI18nReceiver(objName) ||
          scope.isI18nNamespaceImport(objName)
        ) {
          return { kind: "t" };
        }
        return undefined;
      }

      if (
        ts.isPropertyAccessExpression(expr.expression) &&
        expr.expression.expression.kind === ts.SyntaxKind.ThisKeyword &&
        ts.isIdentifier(expr.expression.name) &&
        KNOWN_TRANSLATION_RECEIVERS.has(expr.expression.name.text)
      ) {
        return { kind: "t" };
      }

      return undefined;
    }

    // 3. `.formatMessage(...)` calls: ONLY match scope-tracked `intlObject` or known `intl` receivers
    if (methodName === "formatMessage") {
      if (ts.isIdentifier(expr.expression)) {
        const objName = expr.expression.text;
        const bound = scope.lookup(objName);
        if (bound) {
          if (bound.kind === "intlObject") {
            return { kind: "formatMessage" };
          }
          return undefined;
        }
        if (
          KNOWN_INTL_RECEIVERS.has(objName) ||
          scope.isI18nNamespaceImport(objName)
        ) {
          return { kind: "formatMessage" };
        }
        return undefined;
      }

      if (
        ts.isPropertyAccessExpression(expr.expression) &&
        expr.expression.expression.kind === ts.SyntaxKind.ThisKeyword &&
        ts.isIdentifier(expr.expression.name) &&
        KNOWN_INTL_RECEIVERS.has(expr.expression.name.text)
      ) {
        return { kind: "formatMessage" };
      }

      if (
        ts.isPropertyAccessExpression(expr.expression) &&
        ts.isIdentifier(expr.expression.name) &&
        expr.expression.name.text === "intl"
      ) {
        return { kind: "formatMessage" };
      }

      return undefined;
    }
  }

  return undefined;
}

interface SecondArgOptions {
  ns?: string;
  keyPrefix?: string;
  returnObjects?: boolean;
  context?: {
    value?: string;
    isDynamic: boolean;
  };
}

function inspectSecondArgOptions(
  arg: ts.Expression | undefined,
  scope: ScopeTracker
): SecondArgOptions {
  if (!arg || !ts.isObjectLiteralExpression(arg)) return {};
  const result: SecondArgOptions = {};

  for (const prop of arg.properties) {
    if (
      !ts.isPropertyAssignment(prop) ||
      (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name))
    ) {
      continue;
    }

    const name = prop.name.text;
    const init = unwrapExpression(prop.initializer);

    if (name === "returnObjects" && init.kind === ts.SyntaxKind.TrueKeyword) {
      result.returnObjects = true;
    } else if (name === "ns") {
      if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
        result.ns = init.text.trim() || undefined;
      } else if (ts.isIdentifier(init)) {
        result.ns = scope.lookupConstant(init.text);
      }
    } else if (name === "keyPrefix") {
      if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
        result.keyPrefix = init.text.trim() || undefined;
      } else if (ts.isIdentifier(init)) {
        result.keyPrefix = scope.lookupConstant(init.text);
      }
    } else if (name === "context") {
      if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
        result.context = { value: init.text.trim(), isDynamic: false };
      } else if (ts.isIdentifier(init)) {
        const constVal = scope.lookupConstant(init.text);
        if (constVal !== undefined) {
          result.context = { value: constVal, isDynamic: false };
        } else {
          result.context = { isDynamic: true };
        }
      } else {
        result.context = { isDynamic: true };
      }
    }
  }

  return result;
}

function extractFromFormatMessageCall(
  node: ts.CallExpression,
  sourceFile: ts.SourceFile,
  filePath: string,
  scope: ScopeTracker,
  options: ResolvedScannerOptions
): ExtractedKey[] {
  const firstArg = node.arguments[0];
  if (!firstArg) return [];

  const unwrappedFirst = unwrapExpression(firstArg);
  if (ts.isObjectLiteralExpression(unwrappedFirst)) {
    const descriptorKeys = extractDescriptorObjectIds(
      unwrappedFirst,
      sourceFile,
      filePath,
      scope,
      options
    );
    for (const k of descriptorKeys) {
      if (!k.isDynamicPrefix && !k.isUnresolved) {
        k.providedVars = extractCallsiteProvidedVars(
          node.arguments[1],
          undefined
        );
      }
    }
    return descriptorKeys;
  }

  return [];
}

function extractCallsiteProvidedVars(
  arg1: ts.Expression | undefined,
  arg2: ts.Expression | undefined
): string[] | null {
  if (!arg1) return [];
  const u1 = unwrapExpression(arg1);
  if (ts.isStringLiteral(u1) || ts.isNoSubstitutionTemplateLiteral(u1)) {
    if (!arg2) return null;
    return extractCallsiteVarsFromObject(arg2);
  }
  return extractCallsiteVarsFromObject(u1);
}

function extractCallsiteVarsFromObject(expr: ts.Expression): string[] | null {
  const unwrapped = unwrapExpression(expr);
  if (!ts.isObjectLiteralExpression(unwrapped)) {
    return null;
  }
  const vars = new Set<string>();
  for (const prop of unwrapped.properties) {
    if (ts.isSpreadAssignment(prop)) {
      return null;
    }
    if (ts.isShorthandPropertyAssignment(prop)) {
      if (!I18NEXT_RESERVED_OPTIONS.has(prop.name.text)) {
        vars.add(prop.name.text);
      }
      continue;
    }
    if (ts.isPropertyAssignment(prop)) {
      if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) {
        if (!I18NEXT_RESERVED_OPTIONS.has(prop.name.text)) {
          vars.add(prop.name.text);
        }
        continue;
      }
      return null;
    }
    return null;
  }
  return Array.from(vars).sort();
}

function extractFromDefineMessagesCall(
  node: ts.CallExpression,
  sourceFile: ts.SourceFile,
  filePath: string,
  scope: ScopeTracker,
  options: ResolvedScannerOptions
): ExtractedKey[] {
  const firstArg = node.arguments[0];
  if (!firstArg) return [];
  const unwrapped = unwrapExpression(firstArg);
  if (!ts.isObjectLiteralExpression(unwrapped)) return [];

  // Supports both `defineMessage({ id: 'page.title' })` and `defineMessages({ title: { id: 'page.title' } })`
  const direct = extractDescriptorObjectIds(
    unwrapped,
    sourceFile,
    filePath,
    scope,
    options
  );
  if (direct.length > 0) {
    return direct;
  }

  const results: ExtractedKey[] = [];
  for (const prop of unwrapped.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const inner = unwrapExpression(prop.initializer);
    if (ts.isObjectLiteralExpression(inner)) {
      results.push(
        ...extractDescriptorObjectIds(inner, sourceFile, filePath, scope, options)
      );
    }
  }
  return results;
}

function extractDescriptorObjectIds(
  obj: ts.ObjectLiteralExpression,
  sourceFile: ts.SourceFile,
  filePath: string,
  scope: ScopeTracker,
  options: ResolvedScannerOptions
): ExtractedKey[] {
  for (const prop of obj.properties) {
    if (
      ts.isPropertyAssignment(prop) &&
      (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
      prop.name.text === "id"
    ) {
      const init = unwrapExpression(prop.initializer);
      const candidates = resolveKeyArgumentCandidates(
        init,
        scope,
        sourceFile,
        options
      );

      if (candidates.length === 0) {
        return [
          buildUnresolvedExtractedKey(
            init,
            sourceFile,
            filePath,
            undefined,
            undefined,
            options
          ),
        ];
      }

      const results: ExtractedKey[] = [];
      for (const candidate of candidates) {
        if (candidate.isUnresolved) {
          results.push(
            buildUnresolvedExtractedKey(
              candidate.node,
              sourceFile,
              filePath,
              undefined,
              undefined,
              options,
              candidate.rawKey,
              candidate.fallbackReason,
              candidate.fallbackExternalType
            )
          );
          continue;
        }
        const pos = sourceFile.getLineAndCharacterOfPosition(
          candidate.node.getStart(sourceFile)
        );
        results.push({
          key: resolveKeyWithNamespace(
            candidate.rawKey,
            undefined,
            undefined,
            candidate.isDynamicPrefix,
            options
          ),
          rawKey: candidate.rawKey,
          isDynamicPrefix: candidate.isDynamicPrefix,
          ...(candidate.resolvedFromUnion ? { resolvedFromUnion: true } : {}),
          ...(candidate.fallbackReason
            ? { fallbackReason: candidate.fallbackReason }
            : {}),
          ...(candidate.fallbackExternalType
            ? { fallbackExternalType: true }
            : {}),
          filePath,
          line: pos.line + 1,
          column: pos.character + 1,
        });
      }
      return results;
    }
  }
  return [];
}

export function extractFromJsxElement(
  node: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  sourceFile: ts.SourceFile,
  filePath: string,
  scope: ScopeTracker,
  options: ResolvedScannerOptions
): ExtractedKey | undefined {
  return extractAllFromJsxElement(node, sourceFile, filePath, scope, options)[0];
}

export function extractAllFromJsxElement(
  node: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  sourceFile: ts.SourceFile,
  filePath: string,
  scope: ScopeTracker,
  options: ResolvedScannerOptions
): ExtractedKey[] {
  const canonicalTag = scope.resolveCanonicalJsxTag(node.tagName);
  if (!canonicalTag) {
    return [];
  }

  const keyAttrName = canonicalTag === "Trans" ? "i18nKey" : "id";
  let keyInitializer: ts.JsxAttributeValue | undefined;
  let explicitNs: string | undefined;
  let tPropNamespace: string | undefined;
  let tPropKeyPrefix: string | undefined;

  for (const prop of node.attributes.properties) {
    if (!ts.isJsxAttribute(prop) || !ts.isIdentifier(prop.name)) continue;
    const attrName = prop.name.text;
    if (attrName === keyAttrName) {
      keyInitializer = prop.initializer;
    } else if (attrName === "ns" && prop.initializer) {
      const nsLiteral = unwrapJsxAttributeString(prop.initializer, scope);
      if (nsLiteral && !nsLiteral.isDynamic) {
        explicitNs = nsLiteral.text;
      }
    } else if (
      attrName === "t" &&
      prop.initializer &&
      ts.isJsxExpression(prop.initializer) &&
      prop.initializer.expression &&
      ts.isIdentifier(prop.initializer.expression)
    ) {
      const boundT = scope.lookup(prop.initializer.expression.text);
      if (boundT && boundT.kind === "t") {
        tPropNamespace = boundT.namespace;
        tPropKeyPrefix = boundT.keyPrefix;
      }
    }
  }

  if (!keyInitializer) return [];

  if (ts.isStringLiteral(keyInitializer)) {
    if (!keyInitializer.text) return [];
    const pos = sourceFile.getLineAndCharacterOfPosition(
      keyInitializer.getStart(sourceFile)
    );
    const hasScopeNsOrPrefix =
      tPropNamespace !== undefined || tPropKeyPrefix !== undefined;
    const shouldUseScopeNs =
      !explicitNs &&
      hasScopeNsOrPrefix &&
      !keyInitializer.text.includes(options.namespaceSeparator) &&
      (!tPropNamespace ||
        !keyInitializer.text.startsWith(`${tPropNamespace}${options.keySeparator}`));

    return [
      {
        key: resolveKeyWithNamespace(
          keyInitializer.text,
          shouldUseScopeNs ? tPropNamespace : undefined,
          explicitNs,
          false,
          options,
          shouldUseScopeNs ? tPropKeyPrefix : undefined
        ),
        rawKey: keyInitializer.text,
        isDynamicPrefix: false,
        filePath,
        line: pos.line + 1,
        column: pos.character + 1,
      },
    ];
  }

  if (ts.isJsxExpression(keyInitializer) && keyInitializer.expression) {
    const expr = unwrapExpression(keyInitializer.expression);
    const candidates = resolveKeyArgumentCandidates(
      expr,
      scope,
      sourceFile,
      options
    );
    if (candidates.length === 0) {
      return [
        buildUnresolvedExtractedKey(
          expr,
          sourceFile,
          filePath,
          explicitNs ?? tPropNamespace,
          tPropKeyPrefix,
          options
        ),
      ];
    }

    const results: ExtractedKey[] = [];
    for (const candidate of candidates) {
      if (candidate.isUnresolved) {
        results.push(
          buildUnresolvedExtractedKey(
            candidate.node,
            sourceFile,
            filePath,
            explicitNs ?? tPropNamespace,
            tPropKeyPrefix,
            options,
            candidate.rawKey,
            candidate.fallbackReason,
            candidate.fallbackExternalType
          )
        );
        continue;
      }
      const pos = sourceFile.getLineAndCharacterOfPosition(
        candidate.node.getStart(sourceFile)
      );
      const hasScopeNsOrPrefix =
        tPropNamespace !== undefined || tPropKeyPrefix !== undefined;
      const shouldUseScopeNs =
        !explicitNs &&
        hasScopeNsOrPrefix &&
        !candidate.rawKey.includes(options.namespaceSeparator) &&
        (!tPropNamespace ||
          !candidate.rawKey.startsWith(`${tPropNamespace}${options.keySeparator}`));

      results.push({
        key: resolveKeyWithNamespace(
          candidate.rawKey,
          shouldUseScopeNs ? tPropNamespace : undefined,
          explicitNs,
          candidate.isDynamicPrefix,
          options,
          shouldUseScopeNs ? tPropKeyPrefix : undefined
        ),
        rawKey: candidate.rawKey,
        isDynamicPrefix: candidate.isDynamicPrefix,
        ...(candidate.resolvedFromUnion ? { resolvedFromUnion: true } : {}),
        ...(candidate.fallbackReason
          ? { fallbackReason: candidate.fallbackReason }
          : {}),
        ...(candidate.fallbackExternalType
          ? { fallbackExternalType: true }
          : {}),
        filePath,
        line: pos.line + 1,
        column: pos.character + 1,
      });
    }
    return results;
  }

  return [];
}

function unwrapJsxAttributeString(
  initializer: ts.JsxAttributeValue,
  scope: ScopeTracker
): { text: string; isDynamic: boolean; node: ts.Node } | undefined {
  if (ts.isStringLiteral(initializer)) {
    return { text: initializer.text, isDynamic: false, node: initializer };
  }
  if (ts.isJsxExpression(initializer) && initializer.expression) {
    const expr = unwrapExpression(initializer.expression);
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return { text: expr.text, isDynamic: false, node: expr };
    }
    if (ts.isIdentifier(expr)) {
      const constVal = scope.lookupConstant(expr.text);
      if (constVal) {
        return { text: constVal, isDynamic: false, node: expr };
      }
    }
    if (ts.isTemplateExpression(expr)) {
      return { text: expr.head.text, isDynamic: true, node: expr };
    }
  }
  return undefined;
}
