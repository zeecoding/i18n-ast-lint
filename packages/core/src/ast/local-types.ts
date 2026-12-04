import ts from "typescript";
import type { ResolvedTypeValues, TypeResolver } from "../types.js";

const DEFAULT_MAX_UNION_EXPANSION = 64;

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
 *
 * Resolves same-file:
 * - String & numeric literal unions (`type Status = "pending" | "shipped"`)
 * - String, numeric, and `const` enums
 * - `interface` and inline object type property chains (`order.payment.status`)
 * - `as const` arrays (`(typeof ARR)[number]`) and `keyof typeof MAP`
 * - Nullable/optional unions (`Status | null | undefined`)
 * - Finite template literal types (`` `v1_${Status}` ``)
 *
 * Returns `{ kind: "wide" }` on `string`, `any`, `unknown`, widened template types,
 * or imported/external types so callers safely fall back to prefix protection.
 */
export class LocalTypeResolver implements TypeResolver {
  private readonly typeAliases = new Map<string, ts.TypeNode>();
  private readonly interfaces = new Map<string, InterfaceRecord>();
  private readonly enums = new Map<string, Map<string, string>>();
  private readonly enumValues = new Map<string, string[]>();
  private readonly constArrays = new Map<string, string[]>();
  private readonly constObjects = new Map<string, Map<string, string>>();
  private readonly importedIdentifiers = new Set<string>();
  private readonly sourceFile: ts.SourceFile;
  private readonly maxUnionExpansion: number;
  private indexed = false;

  constructor(sourceFile: ts.SourceFile, maxUnionExpansion = DEFAULT_MAX_UNION_EXPANSION) {
    this.sourceFile = sourceFile;
    this.maxUnionExpansion = maxUnionExpansion;
  }

  private ensureIndexed(): void {
    if (this.indexed) return;
    this.indexed = true;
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
        return this.resolveTypeNodeValues(node.type, new Set());
      }
    }

    // Identifier lookup
    if (ts.isIdentifier(expr)) {
      const binding = this.findLexicalBinding(expr.text, expr);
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
      return this.resolveBindingTarget(binding);
    }

    // Property access chain: `order.status`, `order.payment.status`, `Role.Admin`, `KEYS.LOGIN`
    if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) {
      return this.resolvePropertyAccessValues(expr);
    }

    return { kind: "wide", reason: "unsupported dynamic expression" };
  }

  private resolvePropertyAccessValues(
    expr: ts.PropertyAccessExpression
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

    // 2. Check local `as const` object lookup: `KEYS.HOME`
    if (propSegments.length === 1) {
      const constObj = this.constObjects.get(rootName);
      const val = constObj?.get(propSegments[0]!);
      if (val !== undefined) {
        return { kind: "finite", values: [val] };
      }
    }

    // 3. Look up root identifier's type binding and walk property types
    const binding = this.findLexicalBinding(rootName, expr);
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
        const propLookup = this.lookupPropertyTypeNodes(tn, propName, new Set());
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
      const resolved = this.resolveTypeNodeValues(tn, new Set());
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

  private resolveBindingTarget(binding: LocalBindingTarget): ResolvedTypeValues {
    if (binding.kind === "typeNode") {
      return this.resolveTypeNodeValues(binding.typeNode, new Set());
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
    visitedRefs: Set<string>
  ): { nodes: ts.TypeNode[]; wide?: boolean; isExternal?: boolean; reason?: string } {
    if (ts.isParenthesizedTypeNode(typeNode)) {
      return this.lookupPropertyTypeNodes(typeNode.type, propName, visitedRefs);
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
        for (const baseName of iface.heritageNames) {
          const baseIface = this.interfaces.get(baseName);
          const inherited = baseIface?.properties.get(propName);
          if (inherited) {
            return { nodes: [inherited] };
          }
        }
        return { nodes: [], wide: true, reason: `property "${propName}" not found on "${refName}"` };
      }

      const alias = this.typeAliases.get(refName);
      if (alias) {
        return this.lookupPropertyTypeNodes(alias, propName, nextVisited);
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
        const sub = this.lookupPropertyTypeNodes(branch, propName, visitedRefs);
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
        const sub = this.lookupPropertyTypeNodes(branch, propName, visitedRefs);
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

  private resolveTypeNodeValues(
    typeNode: ts.TypeNode,
    visitedRefs: Set<string>
  ): ResolvedTypeValues {
    if (ts.isParenthesizedTypeNode(typeNode)) {
      return this.resolveTypeNodeValues(typeNode.type, visitedRefs);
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
        const resolved = this.resolveTypeNodeValues(member, visitedRefs);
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
        return this.resolveTypeNodeValues(alias, nextVisited);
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
      return this.resolveKeyOfType(typeNode.type, visitedRefs);
    }

    if (ts.isIndexedAccessTypeNode(typeNode)) {
      return this.resolveIndexedAccessType(typeNode, visitedRefs);
    }

    if (ts.isTemplateLiteralTypeNode(typeNode)) {
      return this.resolveTemplateLiteralType(typeNode, visitedRefs);
    }

    // Wide primitives: string, number, boolean, any, unknown, never, etc.
    return { kind: "wide", reason: "widened primitive or non-literal type" };
  }

  private resolveKeyOfType(
    target: ts.TypeNode,
    visitedRefs: Set<string>
  ): ResolvedTypeValues {
    const unwrapped = ts.isParenthesizedTypeNode(target) ? target.type : target;

    if (ts.isTypeQueryNode(unwrapped)) {
      const name = getEntityNameText(unwrapped.exprName);
      if (name) {
        const constObj = this.constObjects.get(name);
        if (constObj) {
          return { kind: "finite", values: Array.from(constObj.keys()) };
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
          return this.resolveKeyOfType(alias, nextVisited);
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
    visitedRefs: Set<string>
  ): ResolvedTypeValues {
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
      const lookup = this.lookupPropertyTypeNodes(obj, propName, visitedRefs);
      if (!lookup.wide && lookup.nodes.length === 1 && lookup.nodes[0]) {
        return this.resolveTypeNodeValues(lookup.nodes[0], visitedRefs);
      }
    }

    return { kind: "wide", reason: "unresolvable indexed access type" };
  }

  private resolveTemplateLiteralType(
    node: ts.TemplateLiteralTypeNode,
    visitedRefs: Set<string>
  ): ResolvedTypeValues {
    let prefixes = [node.head.text];
    for (const span of node.templateSpans) {
      const spanRes = this.resolveTypeNodeValues(span.type, visitedRefs);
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
      } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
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
        if (ts.isStringLiteral(elUnwrapped) || ts.isNoSubstitutionTemplateLiteral(elUnwrapped)) {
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
      const map = new Map<string, string>();
      for (const prop of unwrapped.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const propName = getPropertyNameText(prop.name);
        if (!propName) continue;
        const propInit = unwrapExpression(prop.initializer);
        if (ts.isStringLiteral(propInit) || ts.isNoSubstitutionTemplateLiteral(propInit)) {
          map.set(propName, propInit.text);
        } else if (ts.isNumericLiteral(propInit)) {
          map.set(propName, propInit.text);
        } else {
          // Record key even if value isn't literal (for `keyof typeof`)
          map.set(propName, propName);
        }
      }
      if (map.size > 0) {
        this.constObjects.set(name, map);
      }
    }
  }

  private findLexicalBinding(
    identifier: string,
    fromNode: ts.Node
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
            const found = this.matchVariableDecl(decl, identifier);
            if (found) return found;
          }
        }
      }

      if (ts.isForOfStatement(current) || ts.isForInStatement(current)) {
        if (ts.isVariableDeclarationList(current.initializer)) {
          for (const decl of current.initializer.declarations) {
            const found = this.matchVariableDecl(decl, identifier);
            if (found) return found;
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
    identifier: string
  ): LocalBindingTarget | undefined {
    const matched = this.matchBindingName(decl.name, decl.type, identifier);
    if (matched) return matched;

    if (ts.isIdentifier(decl.name) && decl.name.text === identifier && decl.initializer) {
      if (
        ts.isAsExpression(decl.initializer) ||
        ts.isTypeAssertionExpression(decl.initializer)
      ) {
        if (!isConstAssertion(decl.initializer.type)) {
          return { kind: "typeNode", typeNode: decl.initializer.type };
        }
      }
      const unwrapped = unwrapExpression(decl.initializer);
      if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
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
      for (const el of name.elements) {
        const propName = el.propertyName
          ? getPropertyNameText(el.propertyName)
          : ts.isIdentifier(el.name)
            ? el.name.text
            : undefined;
        let elType: ts.TypeNode | undefined;
        if (typeNode && propName) {
          const lookup = this.lookupPropertyTypeNodes(typeNode, propName, new Set());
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
