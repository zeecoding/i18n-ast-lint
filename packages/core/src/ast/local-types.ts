import ts from "typescript";
import type { ResolvedTypeValues, TypeResolver } from "../types.js";

const DEFAULT_MAX_UNION_EXPANSION = 64;
const MAX_TYPE_DEPTH = 16;

interface InterfaceRecord {
  properties: Map<string, ts.TypeNode>;
  heritageNames: string[];
}

type LocalBindingTarget =
  | { kind: "typeNode"; typeNode: ts.TypeNode }
  | { kind: "enum"; enumName: string }
  | { kind: "literalValues"; values: string[] }
  | { kind: "constObject"; name: string };

/**
 * Tier A single-file AST type resolver (`@locale-lint/core`).
 *
 * Pure syntax/AST type resolution with zero `node:*` dependencies so it runs
 * identically in Node.js CLI and the client-side browser playground.
 */
export class LocalTypeResolver implements TypeResolver {
  private readonly typeAliases = new Map<string, ts.TypeNode>();
  private readonly interfaces = new Map<string, InterfaceRecord>();
  private readonly enums = new Map<string, Map<string, string>>();
  private readonly enumValues = new Map<string, string[]>();
  private readonly constArrays = new Map<string, string[]>();
  private readonly constObjectValues = new Map<string, Map<string, string>>();
  private readonly constObjectKeys = new Map<string, string[]>();
  private readonly importedIdentifiers = new Set<string>();
  private readonly sourceFile: ts.SourceFile;
  private readonly maxUnionExpansion: number;
  private indexed = false;

  constructor(
    sourceFile: ts.SourceFile,
    maxUnionExpansion = DEFAULT_MAX_UNION_EXPANSION
  ) {
    this.sourceFile = sourceFile;
    this.maxUnionExpansion = maxUnionExpansion;
  }

  private ensureIndexed(): void {
    if (this.indexed) return;
    this.indexed = true;
    ensureParentPointers(this.sourceFile);
    this.indexSourceFile(this.sourceFile);
  }

  public resolveExpressionValues(
    node: ts.Expression,
    _sourceFile: ts.SourceFile
  ): ResolvedTypeValues {
    this.ensureIndexed();
    const expr = unwrapExpression(node);

    // Direct literal expression
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return { kind: "finite", values: [expr.text] };
    }
    if (ts.isNumericLiteral(expr)) {
      return { kind: "finite", values: [expr.text] };
    }

    // Inline `expr as Type` / `expr satisfies Type`
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      if (!isConstAssertion(node.type)) {
        const localTypeParams = collectEnclosingTypeParameters(node);
        return this.resolveTypeNodeValues(node.type, new Set(), localTypeParams, 0);
      }
    }
    if (ts.isSatisfiesExpression(node)) {
      const localTypeParams = collectEnclosingTypeParameters(node);
      return this.resolveTypeNodeValues(node.type, new Set(), localTypeParams, 0);
    }

    const localTypeParams = collectEnclosingTypeParameters(node);

    // Identifier lookup
    if (ts.isIdentifier(expr)) {
      const binding = this.findLexicalBinding(expr.text, expr, new Set());
      if (!binding) {
        if (this.importedIdentifiers.has(expr.text)) {
          return {
            kind: "wide",
            reason: `imported identifier "${expr.text}" requires --type-aware`,
            isExternalType: true,
          };
        }
        return { kind: "wide", reason: `untyped identifier "${expr.text}"` };
      }
      return this.resolveBindingTarget(binding, localTypeParams);
    }

    // Property access chain: `order.status`, `order.payment.status`, `Role.Admin`, `KEYS.AUTH.LOGIN`
    if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) {
      return this.resolvePropertyAccessValues(expr, localTypeParams);
    }

    // Element access: `KEY_MAP[status]` or `KEY_MAP["HOME"]`
    if (ts.isElementAccessExpression(expr)) {
      return this.resolveElementAccessValues(expr, localTypeParams);
    }

    return { kind: "wide", reason: "unsupported dynamic expression" };
  }

  private resolveElementAccessValues(
    expr: ts.ElementAccessExpression,
    localTypeParams: ReadonlyMap<string, ts.TypeNode>
  ): ResolvedTypeValues {
    const chain = extractPropertyChain(expr.expression);
    if (!chain || chain.length === 0) {
      return { kind: "wide", reason: "complex element access target" };
    }

    const keyRes = this.resolveExpressionValues(expr.argumentExpression, this.sourceFile);
    if (keyRes.kind === "wide" || !keyRes.values || keyRes.values.length === 0) {
      return {
        kind: "wide",
        reason: keyRes.reason ?? "dynamic index cannot be resolved statically",
        isExternalType: keyRes.isExternalType,
      };
    }

    const rootName = chain[0]!;
    const prefixSegs = chain.slice(1);
    const constObjVals = this.constObjectValues.get(rootName);

    if (constObjVals) {
      const mapped: string[] = [];
      const seen = new Set<string>();
      for (const k of keyRes.values) {
        const fullProp = [...prefixSegs, k].join(".");
        const val = constObjVals.get(fullProp);
        if (val === undefined) {
          return {
            kind: "wide",
            reason: `property "${fullProp}" on "${rootName}" is not a static literal`,
          };
        }
        if (!seen.has(val)) {
          seen.add(val);
          mapped.push(val);
        }
      }
      return mapped.length > 0
        ? { kind: "finite", values: mapped }
        : { kind: "wide", reason: "empty element access resolution" };
    }

    if (prefixSegs.length === 0) {
      const enumMap = this.enums.get(rootName);
      if (enumMap) {
        const mapped: string[] = [];
        for (const k of keyRes.values) {
          const val = enumMap.get(k);
          if (val === undefined) {
            return { kind: "wide", reason: `unknown enum key "${k}" on "${rootName}"` };
          }
          mapped.push(val);
        }
        return mapped.length > 0
          ? { kind: "finite", values: mapped }
          : { kind: "wide", reason: "empty enum lookup" };
      }
    }

    if (this.importedIdentifiers.has(rootName)) {
      return {
        kind: "wide",
        reason: `imported map "${rootName}" requires --type-aware`,
        isExternalType: true,
      };
    }

    // Fallback: try property lookup on typed object
    const binding = this.findLexicalBinding(rootName, expr, new Set());
    if (binding?.kind === "typeNode") {
      let currentNodes: ts.TypeNode[] = [binding.typeNode];
      for (const seg of prefixSegs) {
        const next: ts.TypeNode[] = [];
        for (const tn of currentNodes) {
          const lookup = this.lookupPropertyTypeNodes(tn, seg, new Set(), localTypeParams, 0);
          if (lookup.wide) {
            return {
              kind: "wide",
              reason: lookup.reason ?? "widened property",
              isExternalType: lookup.isExternal,
            };
          }
          next.push(...lookup.nodes);
        }
        currentNodes = next;
      }

      const combined: string[] = [];
      const seen = new Set<string>();
      for (const keyName of keyRes.values) {
        for (const tn of currentNodes) {
          const lookup = this.lookupPropertyTypeNodes(tn, keyName, new Set(), localTypeParams, 0);
          if (lookup.wide || lookup.nodes.length === 0) {
            return {
              kind: "wide",
              reason: lookup.reason ?? `unresolvable property "${keyName}"`,
              isExternalType: lookup.isExternal,
            };
          }
          for (const propTn of lookup.nodes) {
            const resolved = this.resolveTypeNodeValues(propTn, new Set(), localTypeParams, 0);
            if (resolved.kind === "wide" || !resolved.values) {
              return resolved;
            }
            for (const v of resolved.values) {
              if (!seen.has(v)) {
                seen.add(v);
                combined.push(v);
                if (combined.length > this.maxUnionExpansion) {
                  return {
                    kind: "wide",
                    reason: `union exceeds maxUnionExpansion (${this.maxUnionExpansion})`,
                  };
                }
              }
            }
          }
        }
      }
      if (combined.length > 0) {
        return { kind: "finite", values: combined };
      }
    }

    return { kind: "wide", reason: `unresolvable element access on "${rootName}"` };
  }

  private resolvePropertyAccessValues(
    expr: ts.PropertyAccessExpression,
    localTypeParams: ReadonlyMap<string, ts.TypeNode>
  ): ResolvedTypeValues {
    const chain = extractPropertyChain(expr);
    if (!chain || chain.length < 2) {
      return { kind: "wide", reason: "complex property access" };
    }

    const rootName = chain[0]!;
    const propSegments = chain.slice(1);

    // 1. Check local Enum member access: `Role.Admin`
    if (propSegments.length === 1) {
      const enumMembers = this.enums.get(rootName);
      const memberVal = enumMembers?.get(propSegments[0]!);
      if (memberVal !== undefined) {
        return { kind: "finite", values: [memberVal] };
      }
    }

    // 2. Check local `as const` object lookup: `KEYS.HOME` or nested `KEYS.AUTH.LOGIN`
    // ONLY resolves genuine literal values; non-literal properties never fabricate fake keys.
    const constObj = this.constObjectValues.get(rootName);
    if (constObj) {
      const joinedPath = propSegments.join(".");
      const val = constObj.get(joinedPath);
      if (val !== undefined) {
        return { kind: "finite", values: [val] };
      }
    }

    // 3. Look up root identifier's type binding and walk property types
    const binding = this.findLexicalBinding(rootName, expr, new Set());
    if (!binding) {
      if (this.importedIdentifiers.has(rootName)) {
        return {
          kind: "wide",
          reason: `imported value "${rootName}" requires --type-aware`,
          isExternalType: true,
        };
      }
      return { kind: "wide", reason: `untyped identifier "${rootName}"` };
    }

    if (binding.kind !== "typeNode") {
      return { kind: "wide", reason: `cannot traverse property on "${rootName}"` };
    }

    let currentTypeNodes: ts.TypeNode[] = [binding.typeNode];
    for (const propName of propSegments) {
      const nextNodes: ts.TypeNode[] = [];
      let externalReason: string | undefined;

      for (const tn of currentTypeNodes) {
        const propLookup = this.lookupPropertyTypeNodes(
          tn,
          propName,
          new Set(),
          localTypeParams,
          0
        );
        if (propLookup.isExternal) {
          externalReason = propLookup.reason;
        }
        if (propLookup.wide) {
          return {
            kind: "wide",
            reason: externalReason ?? propLookup.reason ?? `widened property "${propName}"`,
            isExternalType: Boolean(externalReason),
          };
        }
        nextNodes.push(...propLookup.nodes);
      }

      if (nextNodes.length === 0) {
        return {
          kind: "wide",
          reason: externalReason ?? `unknown property "${propName}"`,
          isExternalType: Boolean(externalReason),
        };
      }
      currentTypeNodes = nextNodes;
    }

    // Resolve final property TypeNodes
    const combinedValues: string[] = [];
    const seen = new Set<string>();
    for (const tn of currentTypeNodes) {
      const resolved = this.resolveTypeNodeValues(tn, new Set(), localTypeParams, 0);
      if (resolved.kind === "wide" || !resolved.values) {
        return resolved;
      }
      for (const v of resolved.values) {
        if (!seen.has(v)) {
          seen.add(v);
          combinedValues.push(v);
          if (combinedValues.length > this.maxUnionExpansion) {
            return {
              kind: "wide",
              reason: `union exceeds maxUnionExpansion (${this.maxUnionExpansion})`,
            };
          }
        }
      }
    }

    return combinedValues.length > 0
      ? { kind: "finite", values: combinedValues }
      : { kind: "wide", reason: "empty union" };
  }

  private resolveBindingTarget(
    binding: LocalBindingTarget,
    localTypeParams: ReadonlyMap<string, ts.TypeNode>
  ): ResolvedTypeValues {
    if (binding.kind === "typeNode") {
      return this.resolveTypeNodeValues(binding.typeNode, new Set(), localTypeParams, 0);
    }
    if (binding.kind === "enum") {
      const vals = this.enumValues.get(binding.enumName);
      return vals && vals.length > 0
        ? { kind: "finite", values: [...vals] }
        : { kind: "wide", reason: `empty enum "${binding.enumName}"` };
    }
    if (binding.kind === "literalValues") {
      return { kind: "finite", values: [...binding.values] };
    }
    return { kind: "wide", reason: "object value cannot be used directly as key" };
  }

  private lookupPropertyTypeNodes(
    typeNode: ts.TypeNode,
    propName: string,
    visitedRefs: Set<string>,
    localTypeParams: ReadonlyMap<string, ts.TypeNode>,
    depth: number
  ): { nodes: ts.TypeNode[]; wide?: boolean; isExternal?: boolean; reason?: string } {
    if (depth > MAX_TYPE_DEPTH) {
      return { nodes: [], wide: true, reason: `max type depth (${MAX_TYPE_DEPTH}) exceeded` };
    }

    if (ts.isParenthesizedTypeNode(typeNode)) {
      return this.lookupPropertyTypeNodes(
        typeNode.type,
        propName,
        visitedRefs,
        localTypeParams,
        depth + 1
      );
    }

    if (ts.isTypeLiteralNode(typeNode)) {
      for (const member of typeNode.members) {
        if (
          ts.isPropertySignature(member) &&
          member.name &&
          getPropertyNameText(member.name) === propName
        ) {
          if (!member.type) {
            return { nodes: [], wide: true, reason: `untyped property "${propName}"` };
          }
          return { nodes: [member.type] };
        }
      }
      return { nodes: [], wide: true, reason: `missing property "${propName}"` };
    }

    if (ts.isTypeReferenceNode(typeNode)) {
      const refName = getEntityNameText(typeNode.typeName);
      if (!refName) {
        return { nodes: [], wide: true, reason: "complex type reference" };
      }

      // Utility wrappers: Readonly<T>, Required<T>, Partial<T>, NonNullable<T>
      if (
        (refName === "Readonly" ||
          refName === "Required" ||
          refName === "Partial" ||
          refName === "NonNullable") &&
        typeNode.typeArguments?.[0]
      ) {
        return this.lookupPropertyTypeNodes(
          typeNode.typeArguments[0],
          propName,
          visitedRefs,
          localTypeParams,
          depth + 1
        );
      }

      const paramConstraint = localTypeParams.get(refName);
      if (paramConstraint && !visitedRefs.has(refName)) {
        const nextVisited = new Set(visitedRefs);
        nextVisited.add(refName);
        return this.lookupPropertyTypeNodes(
          paramConstraint,
          propName,
          nextVisited,
          localTypeParams,
          depth + 1
        );
      }

      if (visitedRefs.has(refName)) {
        return { nodes: [], wide: true, reason: `recursive type "${refName}"` };
      }
      const nextVisited = new Set(visitedRefs);
      nextVisited.add(refName);

      const iface = this.interfaces.get(refName);
      if (iface) {
        const direct = iface.properties.get(propName);
        if (direct) {
          return { nodes: [direct] };
        }
        // Walk multi-level interface inheritance recursively
        const inherited = this.lookupInInterfaceHierarchy(
          iface.heritageNames,
          propName,
          nextVisited,
          localTypeParams,
          depth + 1
        );
        if (inherited) {
          return inherited;
        }
        return { nodes: [], wide: true, reason: `property "${propName}" not found on "${refName}"` };
      }

      const alias = this.typeAliases.get(refName);
      if (alias) {
        return this.lookupPropertyTypeNodes(
          alias,
          propName,
          nextVisited,
          localTypeParams,
          depth + 1
        );
      }

      if (this.importedIdentifiers.has(refName)) {
        return {
          nodes: [],
          wide: true,
          isExternal: true,
          reason: `imported type "${refName}" requires --type-aware`,
        };
      }
      return {
        nodes: [],
        wide: true,
        isExternal: true,
        reason: `external type "${refName}" requires --type-aware`,
      };
    }

    if (ts.isUnionTypeNode(typeNode)) {
      const collected: ts.TypeNode[] = [];
      for (const branch of typeNode.types) {
        if (isNullishTypeNode(branch)) continue;
        const sub = this.lookupPropertyTypeNodes(
          branch,
          propName,
          visitedRefs,
          localTypeParams,
          depth + 1
        );
        if (sub.wide) return sub;
        collected.push(...sub.nodes);
      }
      return collected.length > 0
        ? { nodes: collected }
        : { nodes: [], wide: true, reason: `property "${propName}" only on nullish type` };
    }

    if (ts.isIntersectionTypeNode(typeNode)) {
      const collected: ts.TypeNode[] = [];
      for (const branch of typeNode.types) {
        const sub = this.lookupPropertyTypeNodes(
          branch,
          propName,
          visitedRefs,
          localTypeParams,
          depth + 1
        );
        if (!sub.wide) {
          collected.push(...sub.nodes);
        }
      }
      return collected.length > 0
        ? { nodes: collected }
        : { nodes: [], wide: true, reason: `property "${propName}" not found in intersection` };
    }

    return { nodes: [], wide: true, reason: `cannot inspect property "${propName}"` };
  }

  private lookupInInterfaceHierarchy(
    heritageNames: readonly string[],
    propName: string,
    visitedRefs: Set<string>,
    localTypeParams: ReadonlyMap<string, ts.TypeNode>,
    depth: number
  ): { nodes: ts.TypeNode[]; wide?: boolean; isExternal?: boolean; reason?: string } | undefined {
    if (depth > MAX_TYPE_DEPTH) return undefined;
    for (const baseName of heritageNames) {
      if (visitedRefs.has(baseName)) continue;
      const nextVisited = new Set(visitedRefs);
      nextVisited.add(baseName);

      const baseIface = this.interfaces.get(baseName);
      if (baseIface) {
        const prop = baseIface.properties.get(propName);
        if (prop) return { nodes: [prop] };
        const deeper = this.lookupInInterfaceHierarchy(
          baseIface.heritageNames,
          propName,
          nextVisited,
          localTypeParams,
          depth + 1
        );
        if (deeper) return deeper;
      }

      const baseAlias = this.typeAliases.get(baseName);
      if (baseAlias) {
        const res = this.lookupPropertyTypeNodes(
          baseAlias,
          propName,
          nextVisited,
          localTypeParams,
          depth + 1
        );
        if (!res.wide) return res;
      }
    }
    return undefined;
  }

  private resolveTypeNodeValues(
    typeNode: ts.TypeNode,
    visitedRefs: Set<string>,
    localTypeParams: ReadonlyMap<string, ts.TypeNode>,
    depth: number
  ): ResolvedTypeValues {
    if (depth > MAX_TYPE_DEPTH) {
      return { kind: "wide", reason: `max type depth (${MAX_TYPE_DEPTH}) exceeded` };
    }

    if (ts.isParenthesizedTypeNode(typeNode)) {
      return this.resolveTypeNodeValues(
        typeNode.type,
        visitedRefs,
        localTypeParams,
        depth + 1
      );
    }

    if (ts.isLiteralTypeNode(typeNode)) {
      const lit = typeNode.literal;
      if (ts.isStringLiteral(lit) || ts.isNoSubstitutionTemplateLiteral(lit)) {
        return { kind: "finite", values: [lit.text] };
      }
      if (ts.isNumericLiteral(lit)) {
        return { kind: "finite", values: [lit.text] };
      }
      if (
        ts.isPrefixUnaryExpression(lit) &&
        lit.operator === ts.SyntaxKind.MinusToken &&
        ts.isNumericLiteral(lit.operand)
      ) {
        return { kind: "finite", values: [`-${lit.operand.text}`] };
      }
      return { kind: "wide", reason: "non-string/number literal type" };
    }

    if (ts.isUnionTypeNode(typeNode)) {
      const values: string[] = [];
      const seen = new Set<string>();
      for (const member of typeNode.types) {
        if (isNullishTypeNode(member)) continue;
        const resolved = this.resolveTypeNodeValues(
          member,
          visitedRefs,
          localTypeParams,
          depth + 1
        );
        if (resolved.kind === "wide" || !resolved.values) {
          return resolved;
        }
        for (const v of resolved.values) {
          if (!seen.has(v)) {
            seen.add(v);
            values.push(v);
            if (values.length > this.maxUnionExpansion) {
              return {
                kind: "wide",
                reason: `union exceeds maxUnionExpansion (${this.maxUnionExpansion})`,
              };
            }
          }
        }
      }
      return values.length > 0
        ? { kind: "finite", values }
        : { kind: "wide", reason: "union contains only nullish members" };
    }

    if (ts.isTypeReferenceNode(typeNode)) {
      const refName = getEntityNameText(typeNode.typeName);
      if (!refName) {
        return { kind: "wide", reason: "complex type reference" };
      }

      if (refName === "NonNullable" && typeNode.typeArguments?.[0]) {
        return this.resolveTypeNodeValues(
          typeNode.typeArguments[0],
          visitedRefs,
          localTypeParams,
          depth + 1
        );
      }

      if (
        (refName === "Extract" || refName === "Exclude") &&
        typeNode.typeArguments?.[0] &&
        typeNode.typeArguments?.[1]
      ) {
        const left = this.resolveTypeNodeValues(
          typeNode.typeArguments[0],
          visitedRefs,
          localTypeParams,
          depth + 1
        );
        const right = this.resolveTypeNodeValues(
          typeNode.typeArguments[1],
          visitedRefs,
          localTypeParams,
          depth + 1
        );
        if (
          left.kind === "finite" &&
          left.values &&
          right.kind === "finite" &&
          right.values
        ) {
          const rightSet = new Set(right.values);
          const filtered =
            refName === "Extract"
              ? left.values.filter((v) => rightSet.has(v))
              : left.values.filter((v) => !rightSet.has(v));
          return filtered.length > 0
            ? { kind: "finite", values: filtered }
            : { kind: "wide", reason: `empty ${refName} result` };
        }
      }

      // Enclosing function/method generic constraint `<T extends "a" | "b">`
      const genericConstraint = localTypeParams.get(refName);
      if (genericConstraint && !visitedRefs.has(refName)) {
        const nextVisited = new Set(visitedRefs);
        nextVisited.add(refName);
        return this.resolveTypeNodeValues(
          genericConstraint,
          nextVisited,
          localTypeParams,
          depth + 1
        );
      }

      // Qualified enum member type like `Role.Admin`
      if (refName.includes(".")) {
        const [enumName, memberName] = refName.split(".");
        if (enumName && memberName) {
          const memberVal = this.enums.get(enumName)?.get(memberName);
          if (memberVal !== undefined) {
            return { kind: "finite", values: [memberVal] };
          }
        }
      }

      if (visitedRefs.has(refName)) {
        return { kind: "wide", reason: `recursive type alias "${refName}"` };
      }

      const enumVals = this.enumValues.get(refName);
      if (enumVals && enumVals.length > 0) {
        return { kind: "finite", values: [...enumVals] };
      }

      const alias = this.typeAliases.get(refName);
      if (alias) {
        const nextVisited = new Set(visitedRefs);
        nextVisited.add(refName);
        return this.resolveTypeNodeValues(
          alias,
          nextVisited,
          localTypeParams,
          depth + 1
        );
      }

      if (this.importedIdentifiers.has(refName)) {
        return {
          kind: "wide",
          reason: `imported type "${refName}" requires --type-aware`,
          isExternalType: true,
        };
      }

      return {
        kind: "wide",
        reason: `external or unresolvable type "${refName}" requires --type-aware`,
        isExternalType: true,
      };
    }

    if (
      ts.isTypeOperatorNode(typeNode) &&
      typeNode.operator === ts.SyntaxKind.KeyOfKeyword
    ) {
      return this.resolveKeyOfType(
        typeNode.type,
        visitedRefs,
        localTypeParams,
        depth + 1
      );
    }

    if (ts.isIndexedAccessTypeNode(typeNode)) {
      return this.resolveIndexedAccessType(
        typeNode,
        visitedRefs,
        localTypeParams,
        depth + 1
      );
    }

    if (ts.isTemplateLiteralTypeNode(typeNode)) {
      return this.resolveTemplateLiteralType(
        typeNode,
        visitedRefs,
        localTypeParams,
        depth + 1
      );
    }

    return { kind: "wide", reason: "widened primitive or non-literal type" };
  }

  private resolveKeyOfType(
    target: ts.TypeNode,
    visitedRefs: Set<string>,
    localTypeParams: ReadonlyMap<string, ts.TypeNode>,
    depth: number
  ): ResolvedTypeValues {
    if (depth > MAX_TYPE_DEPTH) {
      return { kind: "wide", reason: `max type depth (${MAX_TYPE_DEPTH}) exceeded` };
    }
    const unwrapped = ts.isParenthesizedTypeNode(target) ? target.type : target;

    if (ts.isTypeQueryNode(unwrapped)) {
      const name = getEntityNameText(unwrapped.exprName);
      if (name) {
        const objKeys = this.constObjectKeys.get(name);
        if (objKeys && objKeys.length > 0) {
          return { kind: "finite", values: [...objKeys] };
        }
        const enumMap = this.enums.get(name);
        if (enumMap) {
          return { kind: "finite", values: Array.from(enumMap.keys()) };
        }
        if (this.importedIdentifiers.has(name)) {
          return {
            kind: "wide",
            reason: `imported symbol "${name}" requires --type-aware`,
            isExternalType: true,
          };
        }
      }
    }

    if (ts.isTypeReferenceNode(unwrapped)) {
      const name = getEntityNameText(unwrapped.typeName);
      if (name) {
        const iface = this.interfaces.get(name);
        if (iface) {
          return { kind: "finite", values: Array.from(iface.properties.keys()) };
        }
        const alias = this.typeAliases.get(name);
        if (alias && !visitedRefs.has(name)) {
          const nextVisited = new Set(visitedRefs);
          nextVisited.add(name);
          return this.resolveKeyOfType(
            alias,
            nextVisited,
            localTypeParams,
            depth + 1
          );
        }
      }
    }

    if (ts.isTypeLiteralNode(unwrapped)) {
      const keys: string[] = [];
      for (const m of unwrapped.members) {
        if (ts.isPropertySignature(m) && m.name) {
          const k = getPropertyNameText(m.name);
          if (k) keys.push(k);
        }
      }
      if (keys.length > 0) {
        return { kind: "finite", values: keys };
      }
    }

    return { kind: "wide", reason: "unresolvable keyof target" };
  }

  private resolveIndexedAccessType(
    node: ts.IndexedAccessTypeNode,
    visitedRefs: Set<string>,
    localTypeParams: ReadonlyMap<string, ts.TypeNode>,
    depth: number
  ): ResolvedTypeValues {
    if (depth > MAX_TYPE_DEPTH) {
      return { kind: "wide", reason: `max type depth (${MAX_TYPE_DEPTH}) exceeded` };
    }
    const obj = ts.isParenthesizedTypeNode(node.objectType)
      ? node.objectType.type
      : node.objectType;

    // `(typeof STATUSES)[number]`
    if (
      node.indexType.kind === ts.SyntaxKind.NumberKeyword &&
      ts.isTypeQueryNode(obj)
    ) {
      const name = getEntityNameText(obj.exprName);
      if (name) {
        const arr = this.constArrays.get(name);
        if (arr && arr.length > 0) {
          return { kind: "finite", values: [...arr] };
        }
        if (this.importedIdentifiers.has(name)) {
          return {
            kind: "wide",
            reason: `imported array "${name}" requires --type-aware`,
            isExternalType: true,
          };
        }
      }
    }

    // `Interface["prop"]` or `Alias["prop"]`
    if (
      ts.isLiteralTypeNode(node.indexType) &&
      ts.isStringLiteral(node.indexType.literal)
    ) {
      const propName = node.indexType.literal.text;
      const lookup = this.lookupPropertyTypeNodes(
        obj,
        propName,
        visitedRefs,
        localTypeParams,
        depth + 1
      );
      if (!lookup.wide && lookup.nodes.length === 1 && lookup.nodes[0]) {
        return this.resolveTypeNodeValues(
          lookup.nodes[0],
          visitedRefs,
          localTypeParams,
          depth + 1
        );
      }
    }

    return { kind: "wide", reason: "unresolvable indexed access type" };
  }

  private resolveTemplateLiteralType(
    node: ts.TemplateLiteralTypeNode,
    visitedRefs: Set<string>,
    localTypeParams: ReadonlyMap<string, ts.TypeNode>,
    depth: number
  ): ResolvedTypeValues {
    if (depth > MAX_TYPE_DEPTH) {
      return { kind: "wide", reason: `max type depth (${MAX_TYPE_DEPTH}) exceeded` };
    }
    let prefixes = [node.head.text];
    for (const span of node.templateSpans) {
      const spanRes = this.resolveTypeNodeValues(
        span.type,
        visitedRefs,
        localTypeParams,
        depth + 1
      );
      if (spanRes.kind === "wide" || !spanRes.values || spanRes.values.length === 0) {
        return {
          kind: "wide",
          reason: spanRes.reason ?? "widened template literal type",
          isExternalType: spanRes.isExternalType,
        };
      }
      const next: string[] = [];
      for (const p of prefixes) {
        for (const val of spanRes.values) {
          next.push(`${p}${val}${span.literal.text}`);
          if (next.length > this.maxUnionExpansion) {
            return {
              kind: "wide",
              reason: `template literal type exceeds maxUnionExpansion (${this.maxUnionExpansion})`,
            };
          }
        }
      }
      prefixes = next;
    }
    return { kind: "finite", values: prefixes };
  }

  private indexSourceFile(sourceFile: ts.SourceFile): void {
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && node.importClause) {
        const clause = node.importClause;
        if (clause.name) {
          this.importedIdentifiers.add(clause.name.text);
        }
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            this.importedIdentifiers.add(clause.namedBindings.name.text);
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              this.importedIdentifiers.add(el.name.text);
            }
          }
        }
      } else if (ts.isTypeAliasDeclaration(node)) {
        this.typeAliases.set(node.name.text, node.type);
      } else if (ts.isInterfaceDeclaration(node)) {
        const properties = new Map<string, ts.TypeNode>();
        for (const member of node.members) {
          if (ts.isPropertySignature(member) && member.name && member.type) {
            const propName = getPropertyNameText(member.name);
            if (propName) {
              properties.set(propName, member.type);
            }
          }
        }
        const heritageNames: string[] = [];
        if (node.heritageClauses) {
          for (const hc of node.heritageClauses) {
            for (const expr of hc.types) {
              if (ts.isIdentifier(expr.expression)) {
                heritageNames.push(expr.expression.text);
              }
            }
          }
        }
        this.interfaces.set(node.name.text, { properties, heritageNames });
      } else if (ts.isEnumDeclaration(node)) {
        this.indexEnum(node);
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer
      ) {
        this.indexConstValue(node.name.text, node.initializer);
      }

      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
  }

  private indexEnum(node: ts.EnumDeclaration): void {
    const enumName = node.name.text;
    const memberMap = new Map<string, string>();
    const values: string[] = [];
    let nextNumeric = 0;

    for (const member of node.members) {
      const memberName = getPropertyNameText(member.name);
      if (!memberName) continue;

      if (!member.initializer) {
        const valStr = String(nextNumeric);
        nextNumeric++;
        memberMap.set(memberName, valStr);
        values.push(valStr);
      } else if (
        ts.isStringLiteral(member.initializer) ||
        ts.isNoSubstitutionTemplateLiteral(member.initializer)
      ) {
        const valStr = member.initializer.text;
        memberMap.set(memberName, valStr);
        values.push(valStr);
      } else if (ts.isNumericLiteral(member.initializer)) {
        const num = Number(member.initializer.text);
        const valStr = member.initializer.text;
        if (!Number.isNaN(num)) {
          nextNumeric = num + 1;
        }
        memberMap.set(memberName, valStr);
        values.push(valStr);
      } else if (
        ts.isPrefixUnaryExpression(member.initializer) &&
        member.initializer.operator === ts.SyntaxKind.MinusToken &&
        ts.isNumericLiteral(member.initializer.operand)
      ) {
        const num = -Number(member.initializer.operand.text);
        const valStr = String(num);
        if (!Number.isNaN(num)) {
          nextNumeric = num + 1;
        }
        memberMap.set(memberName, valStr);
        values.push(valStr);
      }
    }

    if (values.length > 0) {
      this.enums.set(enumName, memberMap);
      this.enumValues.set(enumName, values);
    }
  }

  private indexConstValue(name: string, initializer: ts.Expression): void {
    const unwrapped = unwrapExpression(initializer);
    if (ts.isArrayLiteralExpression(unwrapped)) {
      const vals: string[] = [];
      for (const el of unwrapped.elements) {
        const elUnwrapped = unwrapExpression(el);
        if (
          ts.isStringLiteral(elUnwrapped) ||
          ts.isNoSubstitutionTemplateLiteral(elUnwrapped)
        ) {
          vals.push(elUnwrapped.text);
        } else if (ts.isNumericLiteral(elUnwrapped)) {
          vals.push(elUnwrapped.text);
        } else {
          return;
        }
      }
      if (vals.length > 0) {
        this.constArrays.set(name, vals);
      }
    } else if (ts.isObjectLiteralExpression(unwrapped)) {
      const valueMap = new Map<string, string>();
      const topKeys: string[] = [];

      const collectObj = (
        obj: ts.ObjectLiteralExpression,
        prefix: string,
        isTop: boolean
      ): void => {
        for (const prop of obj.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const propName = getPropertyNameText(prop.name);
          if (!propName) continue;
          if (isTop) {
            topKeys.push(propName);
          }
          const path = prefix ? `${prefix}.${propName}` : propName;
          const propInit = unwrapExpression(prop.initializer);
          if (
            ts.isStringLiteral(propInit) ||
            ts.isNoSubstitutionTemplateLiteral(propInit)
          ) {
            valueMap.set(path, propInit.text);
          } else if (ts.isNumericLiteral(propInit)) {
            valueMap.set(path, propInit.text);
          } else if (ts.isObjectLiteralExpression(propInit)) {
            collectObj(propInit, path, false);
          }
          // Non-literal properties are intentionally NOT added to valueMap so fake keys are never fabricated.
        }
      };

      collectObj(unwrapped, "", true);

      if (topKeys.length > 0) {
        this.constObjectKeys.set(name, topKeys);
      }
      if (valueMap.size > 0) {
        this.constObjectValues.set(name, valueMap);
      }
    }
  }

  private findLexicalBinding(
    identifier: string,
    fromNode: ts.Node,
    visitedIds: Set<string>
  ): LocalBindingTarget | undefined {
    let current: ts.Node | undefined = fromNode.parent;

    while (current) {
      if (
        ts.isFunctionDeclaration(current) ||
        ts.isArrowFunction(current) ||
        ts.isFunctionExpression(current) ||
        ts.isMethodDeclaration(current)
      ) {
        for (const param of current.parameters) {
          const found = this.matchBindingName(param.name, param.type, identifier);
          if (found) return found;
        }
      }

      if (
        ts.isBlock(current) ||
        ts.isSourceFile(current) ||
        ts.isCaseClause(current) ||
        ts.isDefaultClause(current)
      ) {
        for (const stmt of current.statements) {
          if (!ts.isVariableStatement(stmt)) continue;
          for (const decl of stmt.declarationList.declarations) {
            const found = this.matchVariableDecl(decl, identifier, visitedIds);
            if (found) return found;
          }
        }
      }

      if (ts.isForOfStatement(current) || ts.isForInStatement(current)) {
        if (ts.isVariableDeclarationList(current.initializer)) {
          for (const decl of current.initializer.declarations) {
            const found = this.matchVariableDecl(decl, identifier, visitedIds);
            if (found) return found;
            if (
              ts.isForOfStatement(current) &&
              ts.isIdentifier(decl.name) &&
              decl.name.text === identifier
            ) {
              const expr = unwrapExpression(current.expression);
              if (ts.isIdentifier(expr)) {
                const arr = this.constArrays.get(expr.text);
                if (arr && arr.length > 0) {
                  return { kind: "literalValues", values: arr };
                }
              }
            }
          }
        }
      }

      current = current.parent;
    }

    if (this.enums.has(identifier)) {
      return { kind: "enum", enumName: identifier };
    }

    return undefined;
  }

  private matchVariableDecl(
    decl: ts.VariableDeclaration,
    identifier: string,
    visitedIds: Set<string>
  ): LocalBindingTarget | undefined {
    const matched = this.matchBindingName(decl.name, decl.type, identifier);
    if (matched) return matched;

    // Handle `const { status } = order` when `decl.type` is absent
    if (
      ts.isObjectBindingPattern(decl.name) &&
      !decl.type &&
      decl.initializer
    ) {
      const initExpr = unwrapExpression(decl.initializer);
      if (ts.isIdentifier(initExpr) && !visitedIds.has(initExpr.text)) {
        const nextVisited = new Set(visitedIds);
        nextVisited.add(initExpr.text);
        const initBinding = this.findLexicalBinding(
          initExpr.text,
          decl,
          nextVisited
        );
        if (initBinding?.kind === "typeNode") {
          const fromInit = this.matchBindingName(
            decl.name,
            initBinding.typeNode,
            identifier
          );
          if (fromInit) return fromInit;
        }
      }
    }

    if (
      ts.isIdentifier(decl.name) &&
      decl.name.text === identifier &&
      decl.initializer
    ) {
      if (
        ts.isAsExpression(decl.initializer) ||
        ts.isTypeAssertionExpression(decl.initializer)
      ) {
        if (!isConstAssertion(decl.initializer.type)) {
          return { kind: "typeNode", typeNode: decl.initializer.type };
        }
      }
      if (ts.isSatisfiesExpression(decl.initializer)) {
        return { kind: "typeNode", typeNode: decl.initializer.type };
      }
      const unwrapped = unwrapExpression(decl.initializer);
      if (
        ts.isStringLiteral(unwrapped) ||
        ts.isNoSubstitutionTemplateLiteral(unwrapped)
      ) {
        return { kind: "literalValues", values: [unwrapped.text] };
      }
      if (ts.isNumericLiteral(unwrapped)) {
        return { kind: "literalValues", values: [unwrapped.text] };
      }
    }

    return undefined;
  }

  private matchBindingName(
    name: ts.BindingName,
    typeNode: ts.TypeNode | undefined,
    identifier: string
  ): LocalBindingTarget | undefined {
    if (ts.isIdentifier(name)) {
      if (name.text === identifier && typeNode) {
        return { kind: "typeNode", typeNode };
      }
      return undefined;
    }

    if (ts.isObjectBindingPattern(name)) {
      const localTypeParams = typeNode
        ? collectEnclosingTypeParameters(typeNode)
        : new Map<string, ts.TypeNode>();
      for (const el of name.elements) {
        const propName = el.propertyName
          ? getPropertyNameText(el.propertyName)
          : ts.isIdentifier(el.name)
            ? el.name.text
            : undefined;
        let elType: ts.TypeNode | undefined;
        if (typeNode && propName) {
          const lookup = this.lookupPropertyTypeNodes(
            typeNode,
            propName,
            new Set(),
            localTypeParams,
            0
          );
          if (!lookup.wide && lookup.nodes.length === 1) {
            elType = lookup.nodes[0];
          }
        }
        const matched = this.matchBindingName(el.name, elType, identifier);
        if (matched) return matched;
      }
    }

    return undefined;
  }
}

function ensureParentPointers(sourceFile: ts.SourceFile): void {
  const firstStmt = sourceFile.statements[0];
  if (firstStmt && firstStmt.parent === sourceFile) {
    return;
  }
  const attach = (node: ts.Node): void => {
    ts.forEachChild(node, (child) => {
      (child as { parent: ts.Node }).parent = node;
      attach(child);
    });
  };
  attach(sourceFile);
}

function collectEnclosingTypeParameters(
  fromNode: ts.Node
): Map<string, ts.TypeNode> {
  const params = new Map<string, ts.TypeNode>();
  let current: ts.Node | undefined = fromNode;
  while (current) {
    if (
      ts.isFunctionDeclaration(current) ||
      ts.isArrowFunction(current) ||
      ts.isFunctionExpression(current) ||
      ts.isMethodDeclaration(current) ||
      ts.isTypeAliasDeclaration(current) ||
      ts.isInterfaceDeclaration(current)
    ) {
      if (current.typeParameters) {
        for (const tp of current.typeParameters) {
          if (tp.constraint && !params.has(tp.name.text)) {
            params.set(tp.name.text, tp.constraint);
          }
        }
      }
    }
    current = current.parent;
  }
  return params;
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

function isConstAssertion(typeNode: ts.TypeNode): boolean {
  return (
    ts.isTypeReferenceNode(typeNode) &&
    ts.isIdentifier(typeNode.typeName) &&
    typeNode.typeName.text === "const"
  );
}

function isNullishTypeNode(node: ts.TypeNode): boolean {
  if (
    node.kind === ts.SyntaxKind.UndefinedKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    node.kind === ts.SyntaxKind.VoidKeyword
  ) {
    return true;
  }
  if (
    ts.isLiteralTypeNode(node) &&
    node.literal.kind === ts.SyntaxKind.NullKeyword
  ) {
    return true;
  }
  return false;
}

function getPropertyNameText(name: ts.PropertyName): string | undefined {
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNumericLiteral(name)
  ) {
    return name.text;
  }
  return undefined;
}

function getEntityNameText(name: ts.EntityName): string | undefined {
  if (ts.isIdentifier(name)) {
    return name.text;
  }
  if (ts.isQualifiedName(name)) {
    const left = getEntityNameText(name.left);
    return left ? `${left}.${name.right.text}` : undefined;
  }
  return undefined;
}

function extractPropertyChain(expr: ts.Expression): string[] | undefined {
  if (ts.isIdentifier(expr)) {
    return [expr.text];
  }
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) {
    const prefix = extractPropertyChain(expr.expression);
    return prefix ? [...prefix, expr.name.text] : undefined;
  }
  return undefined;
}
