import ts from "typescript";

export type TranslationFnKind = "t" | "formatMessage" | "intlObject" | "shadowed";

export interface ScopeBinding {
  kind: TranslationFnKind;
  namespace?: string;
  keyPrefix?: string;
}

interface ScopeFrame {
  bindings?: Map<string, ScopeBinding>;
  constants?: Map<string, string>;
  isFunctionScope: boolean;
}

const KNOWN_I18N_PACKAGES = new Set([
  "react-i18next",
  "next-i18next",
  "i18next",
  "next-intl",
  "next-intl/server",
  "next-intl/routing",
  "next-intl/navigation",
  "react-intl",
  "@formatjs/intl",
]);

const KNOWN_I18N_HOOKS = new Set([
  "useTranslation",
  "useTranslations",
  "getTranslations",
  "getFixedT",
  "createTranslator",
  "useIntl",
  "createIntl",
]);

const SHADOWABLE_DEFAULT_NAMES = new Set([
  "t",
  "formatMessage",
  "Trans",
  "FormattedMessage",
  "defineMessages",
  "defineMessage",
  "useTranslation",
  "useTranslations",
  "getTranslations",
  "getFixedT",
  "createTranslator",
  "useIntl",
  "createIntl",
]);

const NON_TRANSLATION_TYPE_NAMES = new Set([
  "Date",
  "RegExp",
  "Error",
  "TypeError",
  "RangeError",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
  "ChangeEvent",
  "FormEvent",
  "FocusEvent",
  "PointerEvent",
  "TouchEvent",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLButtonElement",
  "Element",
  "Node",
  "Promise",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Array",
  "ReadonlyArray",
  "Number",
  "String",
  "Boolean",
  "Symbol",
  "BigInt",
  "Buffer",
  "Uint8Array",
]);

function isKnownI18nPackage(specifier: string): boolean {
  if (KNOWN_I18N_PACKAGES.has(specifier)) return true;
  for (const pkg of KNOWN_I18N_PACKAGES) {
    if (specifier.startsWith(`${pkg}/`)) return true;
  }
  return false;
}

function isLocalOrAliasedSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("@/") ||
    specifier.startsWith("~/") ||
    specifier.startsWith("#")
  );
}

/**
 * Tracks lexical scopes (both function scopes and block scopes) for:
 * 1. Import aliases & namespace imports from `react-i18next`, `next-intl`, `react-intl`, `i18next`
 * 2. Variable shadowing (parameters with non-translation types, `catch` clauses, loops, local fns/vars, unrelated package imports)
 * 3. Translation hooks:
 *    - react-i18next: `useTranslation('auth', { keyPrefix: 'form' })`, `{ t: tCommon }`, `[t]`, `getFixedT`
 *    - next-intl: `useTranslations('Dashboard.Header')`, `getTranslations(...)`, `createTranslator(...)`
 *    - react-intl: `useIntl()`, `createIntl()`, `{ formatMessage } = useIntl()`
 * 4. Static string constants & frozen key maps:
 *    - `const k = 'menu.home'; t(k)`
 *    - `const KEYS = { HOME: 'menu.home' } as const; t(KEYS.HOME)`
 */
export class ScopeTracker {
  private readonly stack: ScopeFrame[] = [createScopeFrame(true)];
  private readonly importAliases = new Map<string, string>();
  private readonly namespaceImports = new Set<string>();
  private readonly i18nReceivers = new Set<string>();
  private readonly customHooks: ReadonlySet<string>;
  private readonly customFunctions: ReadonlySet<string>;

  constructor(
    customHooks: readonly string[] = [],
    customFunctions: readonly string[] = []
  ) {
    this.customHooks = new Set(customHooks);
    this.customFunctions = new Set(customFunctions);
  }

  public pushScope(isFunctionScope = true): void {
    this.stack.push(createScopeFrame(isFunctionScope));
  }

  public popScope(): void {
    if (this.stack.length > 1) {
      this.stack.pop();
    }
  }

  private getTargetFrame(hoistToFunctionScope = false): ScopeFrame {
    if (hoistToFunctionScope) {
      for (let i = this.stack.length - 1; i >= 0; i--) {
        const frame = this.stack[i];
        if (frame?.isFunctionScope) {
          return frame;
        }
      }
    }
    return this.stack[this.stack.length - 1]!;
  }

  public bind(
    identifier: string,
    binding: ScopeBinding,
    hoistToFunctionScope = false
  ): void {
    const frame = this.getTargetFrame(hoistToFunctionScope);
    if (!frame.bindings) {
      frame.bindings = new Map();
    }
    frame.bindings.set(identifier, binding);
  }

  public bindConstant(
    key: string,
    value: string,
    hoistToFunctionScope = false
  ): void {
    const frame = this.getTargetFrame(hoistToFunctionScope);
    if (!frame.constants) {
      frame.constants = new Map();
    }
    frame.constants.set(key, value);
  }

  public lookup(identifier: string): ScopeBinding | undefined {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const bindings = this.stack[i]?.bindings;
      if (bindings && bindings.has(identifier)) {
        return bindings.get(identifier);
      }
    }
    return undefined;
  }

  public lookupConstant(key: string): string | undefined {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const constants = this.stack[i]?.constants;
      if (constants && constants.has(key)) {
        return constants.get(key);
      }
    }
    return undefined;
  }

  public lookupImportAlias(identifier: string): string | undefined {
    if (!this.importAliases.has(identifier)) return undefined;
    for (let i = this.stack.length - 1; i >= 1; i--) {
      if (this.stack[i]?.bindings?.has(identifier)) {
        return undefined;
      }
    }
    return this.importAliases.get(identifier);
  }

  public isI18nNamespaceImport(identifier: string): boolean {
    if (!this.namespaceImports.has(identifier)) return false;
    for (let i = this.stack.length - 1; i >= 1; i--) {
      if (this.stack[i]?.bindings?.has(identifier)) {
        return false;
      }
    }
    return true;
  }

  public isKnownI18nReceiver(identifier: string): boolean {
    if (!this.i18nReceivers.has(identifier)) return false;
    for (let i = this.stack.length - 1; i >= 1; i--) {
      if (this.stack[i]?.bindings?.has(identifier)) {
        return false;
      }
    }
    return true;
  }

  public resolveCanonicalHookName(expr: ts.Expression): string | undefined {
    if (ts.isIdentifier(expr)) {
      const bound = this.lookup(expr.text);
      if (bound?.kind === "shadowed") return undefined;

      const aliased = this.lookupImportAlias(expr.text);
      if (aliased && (KNOWN_I18N_HOOKS.has(aliased) || this.customHooks.has(aliased))) {
        return aliased;
      }
      if (KNOWN_I18N_HOOKS.has(expr.text) || this.customHooks.has(expr.text)) {
        return expr.text;
      }
      return undefined;
    }

    if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) {
      const propName = expr.name.text;
      if (KNOWN_I18N_HOOKS.has(propName) || this.customHooks.has(propName)) {
        return propName;
      }
    }
    return undefined;
  }

  public resolveCanonicalFunctionName(expr: ts.Expression): string | undefined {
    if (ts.isIdentifier(expr)) {
      const bound = this.lookup(expr.text);
      if (bound?.kind === "shadowed") return undefined;
      return this.lookupImportAlias(expr.text);
    }
    if (
      ts.isPropertyAccessExpression(expr) &&
      ts.isIdentifier(expr.expression) &&
      ts.isIdentifier(expr.name) &&
      this.isI18nNamespaceImport(expr.expression.text)
    ) {
      return expr.name.text;
    }
    return undefined;
  }

  public resolveCanonicalJsxTag(
    tagName: ts.JsxTagNameExpression
  ): "Trans" | "FormattedMessage" | undefined {
    if (ts.isIdentifier(tagName)) {
      const bound = this.lookup(tagName.text);
      if (bound?.kind === "shadowed") return undefined;
      const aliased = this.lookupImportAlias(tagName.text);
      const canonical = aliased ?? tagName.text;
      if (canonical === "Trans" || canonical === "FormattedMessage") {
        return canonical;
      }
      return undefined;
    }
    if (
      ts.isPropertyAccessExpression(tagName) &&
      ts.isIdentifier(tagName.expression) &&
      ts.isIdentifier(tagName.name)
    ) {
      const prop = tagName.name.text;
      if (prop === "Trans" || prop === "FormattedMessage") {
        // Accept namespace imports like `I18n.Trans` or `ReactIntl.FormattedMessage`
        if (
          this.isI18nNamespaceImport(tagName.expression.text) ||
          tagName.expression.text === "ReactIntl" ||
          tagName.expression.text === "I18next"
        ) {
          return prop;
        }
      }
    }
    return undefined;
  }

  /**
   * Returns the most recently bound default namespace in the current or enclosing scope.
   */
  public getActiveNamespace(): string | undefined {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const bindings = this.stack[i]?.bindings;
      if (!bindings) continue;
      const tBinding = bindings.get("t");
      if (tBinding && tBinding.kind !== "shadowed" && (tBinding.namespace || tBinding.keyPrefix)) {
        return combineNsAndKeyPrefix(tBinding.namespace, tBinding.keyPrefix);
      }
      for (const binding of bindings.values()) {
        if (binding.kind !== "shadowed" && (binding.namespace || binding.keyPrefix)) {
          return combineNsAndKeyPrefix(binding.namespace, binding.keyPrefix);
        }
      }
    }
    return undefined;
  }

  public inspectImportDeclaration(node: ts.ImportDeclaration): void {
    const clause = node.importClause;
    if (!clause || clause.isTypeOnly) return;
    if (!ts.isStringLiteral(node.moduleSpecifier)) return;

    const specifier = node.moduleSpecifier.text;
    const isI18nPkg = isKnownI18nPackage(specifier);
    const isLocal = isLocalOrAliasedSpecifier(specifier);
    const rootFrame = this.stack[0]!;
    const bindRoot = (name: string, binding: ScopeBinding) => {
      if (!rootFrame.bindings) rootFrame.bindings = new Map();
      rootFrame.bindings.set(name, binding);
    };

    if (isI18nPkg) {
      if (clause.name) {
        if (specifier === "i18next" || specifier.startsWith("i18next/")) {
          this.i18nReceivers.add(clause.name.text);
        } else {
          this.namespaceImports.add(clause.name.text);
        }
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          this.namespaceImports.add(clause.namedBindings.name.text);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            const imported = el.propertyName?.text ?? el.name.text;
            const local = el.name.text;
            this.importAliases.set(local, imported);
            if (imported === "t") {
              bindRoot(local, { kind: "t" });
            } else if (imported === "formatMessage") {
              bindRoot(local, { kind: "formatMessage" });
            } else if (imported === "i18n" || imported === "i18next") {
              this.i18nReceivers.add(local);
            }
          }
        }
      }
      return;
    }

    // Clearly external non-i18n package: shadow standard i18n symbol names unless user explicitly configured them
    if (!isLocal) {
      const shadowIfDefault = (localName: string) => {
        if (
          SHADOWABLE_DEFAULT_NAMES.has(localName) &&
          !this.customFunctions.has(localName) &&
          !this.customHooks.has(localName)
        ) {
          bindRoot(localName, { kind: "shadowed" });
        }
      };

      if (clause.name) {
        shadowIfDefault(clause.name.text);
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          shadowIfDefault(clause.namedBindings.name.text);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (!el.isTypeOnly) {
              shadowIfDefault(el.name.text);
            }
          }
        }
      }
    }
  }

  public inspectFunctionLikeParameters(node: ts.SignatureDeclaration): void {
    for (const param of node.parameters) {
      if (ts.isIdentifier(param.name)) {
        const name = param.name.text;
        if (
          SHADOWABLE_DEFAULT_NAMES.has(name) &&
          !this.customFunctions.has(name) &&
          !this.customHooks.has(name) &&
          isClearlyNonTranslationTypeNode(param.type)
        ) {
          this.bind(name, { kind: "shadowed" });
        }
      } else if (
        ts.isObjectBindingPattern(param.name) &&
        isClearlyNonTranslationTypeNode(param.type)
      ) {
        this.shadowBindingPatternIdentifiers(param.name);
      } else if (ts.isArrayBindingPattern(param.name)) {
        this.shadowBindingPatternIdentifiers(param.name);
      }
    }
  }

  public inspectCatchClause(node: ts.CatchClause): void {
    if (node.variableDeclaration) {
      this.shadowBindingPatternIdentifiers(node.variableDeclaration.name);
    }
  }

  public inspectDeclarationShadowing(
    node: ts.FunctionDeclaration | ts.ClassDeclaration
  ): void {
    if (!node.name) return;
    const name = node.name.text;
    if (this.customFunctions.has(name) || this.customHooks.has(name)) {
      return;
    }

    if (ts.isClassDeclaration(node)) {
      if (SHADOWABLE_DEFAULT_NAMES.has(name)) {
        this.bind(name, { kind: "shadowed" }, true);
      }
      return;
    }

    if (ts.isFunctionDeclaration(node) && SHADOWABLE_DEFAULT_NAMES.has(name)) {
      // Shadow if it has 0 parameters or first parameter has a clearly non-key type (like number/boolean)
      if (node.parameters.length === 0) {
        this.bind(name, { kind: "shadowed" }, true);
        return;
      }
      const firstParam = node.parameters[0];
      if (firstParam && isClearlyNonTranslationFirstParamType(firstParam.type)) {
        this.bind(name, { kind: "shadowed" }, true);
      }
    }
  }

  public inspectForLoopInitializer(
    initializer: ts.ForInitializer | undefined
  ): void {
    if (!initializer || !ts.isVariableDeclarationList(initializer)) return;
    const isVar =
      (initializer.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) === 0;
    for (const decl of initializer.declarations) {
      if (!decl.initializer) {
        this.shadowBindingPatternIdentifiers(decl.name, isVar);
      }
    }
  }

  private shadowBindingPatternIdentifiers(
    name: ts.BindingName,
    hoist = false
  ): void {
    if (ts.isIdentifier(name)) {
      const id = name.text;
      if (
        SHADOWABLE_DEFAULT_NAMES.has(id) &&
        !this.customFunctions.has(id) &&
        !this.customHooks.has(id)
      ) {
        this.bind(id, { kind: "shadowed" }, hoist);
      }
      return;
    }
    if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const el of name.elements) {
        if (ts.isBindingElement(el)) {
          this.shadowBindingPatternIdentifiers(el.name, hoist);
        }
      }
    }
  }

  public inspectVariableDeclaration(
    node: ts.VariableDeclaration,
    isVarOverride?: boolean
  ): void {
    const isVar =
      isVarOverride ??
      (Boolean(node.parent) &&
        ts.isVariableDeclarationList(node.parent) &&
        (node.parent.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) === 0);

    if (!node.initializer) {
      if (
        ts.isIdentifier(node.name) &&
        SHADOWABLE_DEFAULT_NAMES.has(node.name.text) &&
        !this.customFunctions.has(node.name.text) &&
        !this.customHooks.has(node.name.text) &&
        isClearlyNonTranslationTypeNode(node.type)
      ) {
        this.bind(node.name.text, { kind: "shadowed" }, isVar);
      }
      return;
    }

    // 1. Track static string constants and object literal string maps (for `const k = 'menu.home'; t(k)`)
    const unwrappedInit = unwrapValueExpression(node.initializer);
    if (
      ts.isIdentifier(node.name) &&
      (ts.isStringLiteral(unwrappedInit) ||
        ts.isNoSubstitutionTemplateLiteral(unwrappedInit))
    ) {
      if (unwrappedInit.text) {
        this.bindConstant(node.name.text, unwrappedInit.text, isVar);
      }
      if (
        SHADOWABLE_DEFAULT_NAMES.has(node.name.text) &&
        !this.customFunctions.has(node.name.text) &&
        !this.customHooks.has(node.name.text)
      ) {
        this.bind(node.name.text, { kind: "shadowed" }, isVar);
      }
      return;
    }

    if (
      ts.isIdentifier(node.name) &&
      ts.isObjectLiteralExpression(unwrappedInit)
    ) {
      this.recordObjectConstants(node.name.text, unwrappedInit, isVar);
    }

    // 2. Check alias/reassignment from an already-bound variable (`const translate = t`, `const { formatMessage } = intl`)
    if (ts.isIdentifier(unwrappedInit)) {
      const existing = this.lookup(unwrappedInit.text);
      if (existing && existing.kind !== "shadowed") {
        if (ts.isIdentifier(node.name)) {
          this.bind(node.name.text, existing, isVar);
          return;
        }
        if (
          existing.kind === "intlObject" &&
          ts.isObjectBindingPattern(node.name)
        ) {
          this.bindIntlDestructuring(node.name, isVar);
          return;
        }
      }
    }

    // 3. Track translation hook calls
    const callExpr = unwrapCallExpression(node.initializer);
    if (!callExpr) {
      // Non-call initializer assigned to `t` / `formatMessage` / etc.
      if (
        ts.isIdentifier(node.name) &&
        SHADOWABLE_DEFAULT_NAMES.has(node.name.text) &&
        !this.customFunctions.has(node.name.text) &&
        !this.customHooks.has(node.name.text) &&
        isClearlyNonTranslationValueInit(unwrappedInit)
      ) {
        this.bind(node.name.text, { kind: "shadowed" }, isVar);
      }
      return;
    }

    const hookName = this.resolveCanonicalHookName(callExpr.expression);
    if (!hookName) {
      // Calling a non-i18n function (e.g. `const t = performance.now()`) with a non-translation type annotation
      if (
        ts.isIdentifier(node.name) &&
        SHADOWABLE_DEFAULT_NAMES.has(node.name.text) &&
        !this.customFunctions.has(node.name.text) &&
        !this.customHooks.has(node.name.text) &&
        isClearlyNonTranslationTypeNode(node.type)
      ) {
        this.bind(node.name.text, { kind: "shadowed" }, isVar);
      }
      return;
    }

    if (hookName === "useTranslation") {
      const ns = extractFirstNamespaceArg(callExpr.arguments[0]);
      const keyPrefix =
        extractKeyPrefixFromArg(callExpr.arguments[1]) ??
        extractKeyPrefixFromArg(callExpr.arguments[0]);
      this.bindUseTranslationPattern(node.name, ns, keyPrefix, isVar);
    } else if (
      hookName === "useTranslations" ||
      hookName === "getTranslations" ||
      hookName === "createTranslator"
    ) {
      const ns = extractFirstNamespaceArg(callExpr.arguments[0]);
      if (ts.isIdentifier(node.name)) {
        this.bind(node.name.text, { kind: "t", namespace: ns }, isVar);
      }
    } else if (hookName === "getFixedT") {
      const ns = extractFirstNamespaceArg(callExpr.arguments[1]);
      const keyPrefix = extractStringValueArg(callExpr.arguments[2]);
      if (ts.isIdentifier(node.name)) {
        this.bind(
          node.name.text,
          { kind: "t", namespace: ns, keyPrefix },
          isVar
        );
      }
    } else if (this.customHooks.has(hookName)) {
      const ns = extractFirstNamespaceArg(callExpr.arguments[0]);
      const keyPrefix =
        extractKeyPrefixFromArg(callExpr.arguments[1]) ??
        extractKeyPrefixFromArg(callExpr.arguments[0]);
      this.bindUseTranslationPattern(node.name, ns, keyPrefix, isVar);
    } else if (hookName === "useIntl" || hookName === "createIntl") {
      if (ts.isIdentifier(node.name)) {
        this.bind(node.name.text, { kind: "intlObject" }, isVar);
      } else if (ts.isObjectBindingPattern(node.name)) {
        this.bindIntlDestructuring(node.name, isVar);
      }
    }
  }

  private bindUseTranslationPattern(
    name: ts.BindingName,
    namespace: string | undefined,
    keyPrefix: string | undefined,
    hoist: boolean
  ): void {
    if (ts.isObjectBindingPattern(name)) {
      for (const element of name.elements) {
        const propName = element.propertyName
          ? getPropertyNameText(element.propertyName)
          : ts.isIdentifier(element.name)
            ? element.name.text
            : undefined;
        if (propName === "t" && ts.isIdentifier(element.name)) {
          this.bind(
            element.name.text,
            { kind: "t", namespace, keyPrefix },
            hoist
          );
        }
      }
    } else if (ts.isArrayBindingPattern(name)) {
      const firstElem = name.elements[0];
      if (
        firstElem &&
        ts.isBindingElement(firstElem) &&
        ts.isIdentifier(firstElem.name)
      ) {
        this.bind(
          firstElem.name.text,
          { kind: "t", namespace, keyPrefix },
          hoist
        );
      }
    } else if (ts.isIdentifier(name)) {
      this.bind(name.text, { kind: "t", namespace, keyPrefix }, hoist);
    }
  }

  private bindIntlDestructuring(
    pattern: ts.ObjectBindingPattern,
    hoist: boolean
  ): void {
    for (const element of pattern.elements) {
      const propName = element.propertyName
        ? getPropertyNameText(element.propertyName)
        : ts.isIdentifier(element.name)
          ? element.name.text
          : undefined;
      if (propName === "formatMessage" && ts.isIdentifier(element.name)) {
        this.bind(element.name.text, { kind: "formatMessage" }, hoist);
      }
    }
  }

  private recordObjectConstants(
    prefix: string,
    obj: ts.ObjectLiteralExpression,
    hoist: boolean
  ): void {
    for (const prop of obj.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const propName = getPropertyNameText(prop.name);
      if (!propName) continue;
      const val = unwrapValueExpression(prop.initializer);
      const fullPath = `${prefix}.${propName}`;
      if (ts.isStringLiteral(val) || ts.isNoSubstitutionTemplateLiteral(val)) {
        if (val.text) {
          this.bindConstant(fullPath, val.text, hoist);
        }
      } else if (ts.isObjectLiteralExpression(val)) {
        this.recordObjectConstants(fullPath, val, hoist);
      }
    }
  }
}

function createScopeFrame(isFunctionScope: boolean): ScopeFrame {
  return {
    isFunctionScope,
  };
}

export function combineNsAndKeyPrefix(
  ns: string | undefined,
  keyPrefix: string | undefined,
  separator = "."
): string | undefined {
  if (ns && keyPrefix) {
    return `${ns}${separator}${keyPrefix}`;
  }
  return ns ?? keyPrefix;
}

function isClearlyNonTranslationTypeNode(
  typeNode: ts.TypeNode | undefined
): boolean {
  if (!typeNode) return false;
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return isClearlyNonTranslationTypeNode(typeNode.type);
  }
  switch (typeNode.kind) {
    case ts.SyntaxKind.NumberKeyword:
    case ts.SyntaxKind.StringKeyword:
    case ts.SyntaxKind.BooleanKeyword:
    case ts.SyntaxKind.BigIntKeyword:
    case ts.SyntaxKind.SymbolKeyword:
    case ts.SyntaxKind.VoidKeyword:
    case ts.SyntaxKind.NeverKeyword:
    case ts.SyntaxKind.NullKeyword:
    case ts.SyntaxKind.UndefinedKeyword:
    case ts.SyntaxKind.ObjectKeyword:
      return true;
  }
  if (ts.isArrayTypeNode(typeNode) || ts.isTupleTypeNode(typeNode)) {
    return true;
  }
  if (ts.isTypeReferenceNode(typeNode)) {
    const name = ts.isIdentifier(typeNode.typeName)
      ? typeNode.typeName.text
      : undefined;
    if (name && NON_TRANSLATION_TYPE_NAMES.has(name)) {
      return true;
    }
  }
  if (ts.isFunctionTypeNode(typeNode)) {
    if (typeNode.parameters.length === 0) return true;
    const firstParam = typeNode.parameters[0];
    if (firstParam && isClearlyNonTranslationFirstParamType(firstParam.type)) {
      return true;
    }
  }
  return false;
}

function isClearlyNonTranslationFirstParamType(
  typeNode: ts.TypeNode | undefined
): boolean {
  if (!typeNode) return false;
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return isClearlyNonTranslationFirstParamType(typeNode.type);
  }
  switch (typeNode.kind) {
    case ts.SyntaxKind.NumberKeyword:
    case ts.SyntaxKind.BooleanKeyword:
    case ts.SyntaxKind.BigIntKeyword:
    case ts.SyntaxKind.SymbolKeyword:
    case ts.SyntaxKind.VoidKeyword:
    case ts.SyntaxKind.NeverKeyword:
    case ts.SyntaxKind.NullKeyword:
    case ts.SyntaxKind.UndefinedKeyword:
      return true;
  }
  if (ts.isArrayTypeNode(typeNode) || ts.isTupleTypeNode(typeNode)) {
    return true;
  }
  if (ts.isTypeReferenceNode(typeNode)) {
    const name = ts.isIdentifier(typeNode.typeName)
      ? typeNode.typeName.text
      : undefined;
    if (name && NON_TRANSLATION_TYPE_NAMES.has(name)) {
      return true;
    }
  }
  return false;
}

function isClearlyNonTranslationValueInit(expr: ts.Expression): boolean {
  if (
    ts.isNumericLiteral(expr) ||
    ts.isBigIntLiteral(expr) ||
    expr.kind === ts.SyntaxKind.TrueKeyword ||
    expr.kind === ts.SyntaxKind.FalseKeyword ||
    expr.kind === ts.SyntaxKind.NullKeyword ||
    ts.isObjectLiteralExpression(expr) ||
    ts.isArrayLiteralExpression(expr) ||
    ts.isClassExpression(expr) ||
    ts.isNewExpression(expr) ||
    ts.isRegularExpressionLiteral(expr) ||
    ts.isBinaryExpression(expr)
  ) {
    return true;
  }
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
    if (expr.parameters.length === 0) return true;
    const firstParam = expr.parameters[0];
    if (firstParam && isClearlyNonTranslationFirstParamType(firstParam.type)) {
      return true;
    }
  }
  return false;
}

function unwrapValueExpression(expr: ts.Expression): ts.Expression {
  let current: ts.Expression = expr;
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

function unwrapCallExpression(expr: ts.Expression): ts.CallExpression | undefined {
  let current: ts.Expression = expr;
  while (
    ts.isAwaitExpression(current) ||
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return ts.isCallExpression(current) ? current : undefined;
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

function extractFirstNamespaceArg(arg: ts.Expression | undefined): string | undefined {
  if (!arg) return undefined;
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
    return arg.text.trim() || undefined;
  }
  if (ts.isArrayLiteralExpression(arg) && arg.elements.length > 0) {
    const first = arg.elements[0];
    if (
      first &&
      (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))
    ) {
      return first.text.trim() || undefined;
    }
  }
  if (ts.isObjectLiteralExpression(arg)) {
    for (const prop of arg.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        getPropertyNameText(prop.name) === "namespace" &&
        (ts.isStringLiteral(prop.initializer) ||
          ts.isNoSubstitutionTemplateLiteral(prop.initializer))
      ) {
        return prop.initializer.text.trim() || undefined;
      }
    }
  }
  return undefined;
}

function extractKeyPrefixFromArg(arg: ts.Expression | undefined): string | undefined {
  if (!arg || !ts.isObjectLiteralExpression(arg)) return undefined;
  for (const prop of arg.properties) {
    if (
      ts.isPropertyAssignment(prop) &&
      getPropertyNameText(prop.name) === "keyPrefix" &&
      (ts.isStringLiteral(prop.initializer) ||
        ts.isNoSubstitutionTemplateLiteral(prop.initializer))
    ) {
      return prop.initializer.text.trim() || undefined;
    }
  }
  return undefined;
}

function extractStringValueArg(arg: ts.Expression | undefined): string | undefined {
  if (!arg) return undefined;
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
    return arg.text.trim() || undefined;
  }
  return undefined;
}
