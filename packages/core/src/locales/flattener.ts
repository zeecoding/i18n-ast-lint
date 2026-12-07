import {
  parseTree,
  printParseErrorCode,
  type Node as JsonNode,
  type ParseError,
} from "jsonc-parser";
import type {
  DuplicateLocaleKey,
  FlattenedLocale,
  FlattenedLocaleEntry,
  FlattenedLocaleRecord,
  LocaleKeyCollision,
} from "../types.js";

export interface FlattenOptions {
  keySeparator?: string;
  filePath?: string;
}

const PLURAL_SUFFIXES = [
  "_zero",
  "_one",
  "_two",
  "_few",
  "_many",
  "_other",
  "_0",
  "_1",
  "_2",
  "_3",
  "_4",
  "_5",
  "_ordinal_zero",
  "_ordinal_one",
  "_ordinal_two",
  "_ordinal_few",
  "_ordinal_many",
  "_ordinal_other",
] as const;

export class LocaleParseError extends Error {
  public readonly filePath?: string;
  public readonly offset: number;
  public readonly line: number;
  public readonly column: number;

  constructor(
    message: string,
    offset: number,
    filePath?: string,
    line = 1,
    column = 1
  ) {
    super(message);
    this.name = "LocaleParseError";
    this.offset = offset;
    this.filePath = filePath;
    this.line = line;
    this.column = column;
  }
}

/**
 * Iteratively flattens a raw JSON locale string into separator-joined keys while
 * storing the exact `jsonPath`, 1-indexed `line`/`column`, duplicate sibling keys,
 * and flattened-key collisions (e.g. `"auth.login"` vs `{"auth": {"login": ...}}`).
 */
export function flattenLocale(
  rawJson: string,
  options?: FlattenOptions
): FlattenedLocale {
  return flattenLocaleWithTree(rawJson, options).flattened;
}

/**
 * Internal helper returning both the flattened locale representation and the parsed
 * `jsonc-parser` root AST node for the unmodified `rawJson` so callers like `pruneUnusedKeys`
 * avoid parsing the same document twice.
 */
export function flattenLocaleWithTree(
  rawJson: string,
  options?: FlattenOptions
): { flattened: FlattenedLocale; root: JsonNode } {
  const keySeparator = options?.keySeparator ?? ".";
  const errors: ParseError[] = [];
  const root = parseTree(rawJson, errors, {
    allowTrailingComma: false,
    disallowComments: true,
  });

  const lineStarts = computeLineStarts(rawJson);

  if (errors.length > 0 || !root || root.type !== "object") {
    const firstError = errors[0];
    const offset = firstError?.offset ?? 0;
    const { line, column } = offsetToLineColumn(offset, lineStarts);
    const errDesc = firstError
      ? `${printParseErrorCode(firstError.error)} at line ${line}, column ${column}`
      : `Root JSON value must be an object (line ${line}, column ${column})`;
    const fileLabel = options?.filePath ? ` in ${options.filePath}` : "";
    throw new LocaleParseError(
      `Invalid JSON syntax${fileLabel}: ${errDesc}`,
      offset,
      options?.filePath,
      line,
      column
    );
  }

  const values: Record<string, string> = Object.create(null) as Record<string, string>;
  const entries: Record<string, FlattenedLocaleEntry> = Object.create(null) as Record<
    string,
    FlattenedLocaleEntry
  >;
  const duplicates: DuplicateLocaleKey[] = [];
  const allEntries: FlattenedLocaleRecord[] = [];
  const pathIdToAllIndex = new Map<string, number>();
  const flatKeyToPathId = new Map<string, string>();
  const collisionsMap = new Map<string, FlattenedLocaleEntry[]>();

  // Iterative DFS stack using a mutable shared path array to avoid O(depth^2) copying
  // and prevent stack overflow on deeply nested JSON objects.
  const currentPath: Array<string | number> = [];
  const stack: Array<
    | { kind: "visit"; node: JsonNode; locNode: JsonNode; seg?: string | number; isDup?: boolean }
    | { kind: "pop" }
  > = [{ kind: "visit", node: root, locNode: root }];

  while (stack.length > 0) {
    const item = stack.pop()!;
    if (item.kind === "pop") {
      currentPath.pop();
      continue;
    }

    if (item.seg !== undefined) {
      currentPath.push(item.seg);
      stack.push({ kind: "pop" });
    }

    const { node, locNode } = item;

    if (node.type === "object") {
      if (!node.children || node.children.length === 0) continue;

      const seenSiblingKeys = new Set<string>();
      const pendingProps: Array<{
        valNode: JsonNode;
        keyNode: JsonNode;
        segment: string;
      }> = [];

      for (const propNode of node.children) {
        if (
          propNode.type !== "property" ||
          !propNode.children ||
          propNode.children.length < 2
        ) {
          continue;
        }
        const keyNode = propNode.children[0];
        const valNode = propNode.children[1];
        if (!keyNode || !valNode) continue;

        const segment = String(keyNode.value ?? "");
        if (seenSiblingKeys.has(segment)) {
          const { line, column } = offsetToLineColumn(keyNode.offset, lineStarts);
          const dupFlatKey =
            currentPath.length > 0
              ? `${currentPath.map(String).join(keySeparator)}${keySeparator}${segment}`
              : segment;
          duplicates.push({
            key: dupFlatKey,
            line,
            column,
          });
        } else {
          seenSiblingKeys.add(segment);
        }

        pendingProps.push({ valNode, keyNode, segment });
      }

      // Push in reverse order so DFS visits properties in original document order
      for (let i = pendingProps.length - 1; i >= 0; i--) {
        const p = pendingProps[i]!;
        stack.push({
          kind: "visit",
          node: p.valNode,
          locNode: p.keyNode,
          seg: p.segment,
        });
      }
    } else if (node.type === "array") {
      if (!node.children || node.children.length === 0) continue;
      for (let idx = node.children.length - 1; idx >= 0; idx--) {
        const elemNode = node.children[idx];
        if (!elemNode) continue;
        stack.push({
          kind: "visit",
          node: elemNode,
          locNode: elemNode,
          seg: idx,
        });
      }
    } else if (
      node.type === "string" ||
      node.type === "number" ||
      node.type === "boolean"
    ) {
      const jsonPath = [...currentPath];
      const flatKey = jsonPath.map(String).join(keySeparator);
      const strValue = String(node.value ?? "");
      const { line, column } = offsetToLineColumn(locNode.offset, lineStarts);
      const entry: FlattenedLocaleEntry = {
        value: strValue,
        jsonPath,
        line,
        column,
      };
      const pathId = computeFastPathId(jsonPath);

      const existingPathId = flatKeyToPathId.get(flatKey);
      if (existingPathId === undefined) {
        flatKeyToPathId.set(flatKey, pathId);
        values[flatKey] = strValue;
        entries[flatKey] = entry;
      } else if (existingPathId === pathId) {
        // Duplicate sibling property at exact same JSON path: update value to match JSON semantics
        values[flatKey] = strValue;
        entries[flatKey] = entry;
      } else {
        // Distinct JSON path colliding onto the same flattened key! Never silently overwrite!
        let list = collisionsMap.get(flatKey);
        if (!list) {
          list = [entries[flatKey]!];
          collisionsMap.set(flatKey, list);
        }
        list.push(entry);
      }

      const existingAllIdx = pathIdToAllIndex.get(pathId);
      const record: FlattenedLocaleRecord = {
        value: strValue,
        jsonPath,
        line,
        column,
        key: flatKey,
        pathId,
      };
      if (existingAllIdx !== undefined) {
        allEntries[existingAllIdx] = record;
      } else {
        pathIdToAllIndex.set(pathId, allEntries.length);
        allEntries.push(record);
      }
    }
  }

  const collisions: LocaleKeyCollision[] = [];
  for (const [key, collidingEntries] of collisionsMap.entries()) {
    collisions.push({ key, entries: collidingEntries });
  }

  return {
    flattened: {
      values,
      entries,
      duplicates,
      allEntries,
      collisions,
    },
    root,
  };
}

/**
 * Strips a known plural suffix from a key if present.
 * E.g. `cart.items_one` -> `cart.items`, `cart.items_other` -> `cart.items`.
 */
export function stripPluralSuffix(key: string): string | undefined {
  for (const suffix of PLURAL_SUFFIXES) {
    if (key.endsWith(suffix) && key.length > suffix.length) {
      return key.slice(0, -suffix.length);
    }
  }
  return undefined;
}

/**
 * Checks whether `candidateKey` is a plural variant (e.g. `items_one`, `items_other`)
 * of any key in `usedKeys`.
 */
export function isPluralVariantOfUsedKey(
  candidateKey: string,
  usedKeys: ReadonlySet<string>
): boolean {
  const baseKey = stripPluralSuffix(candidateKey);
  if (!baseKey) return false;
  return usedKeys.has(baseKey);
}

/**
 * Checks whether a base key (e.g. `cart.items`) is satisfied by plural variant keys
 * (e.g. `cart.items_one` / `cart.items_other`) inside a locale map.
 */
export function hasPluralVariantsInLocale(
  baseKey: string,
  localeValues: Readonly<Record<string, string>>
): boolean {
  for (const suffix of PLURAL_SUFFIXES) {
    if (Object.prototype.hasOwnProperty.call(localeValues, `${baseKey}${suffix}`)) {
      return true;
    }
  }
  return false;
}

function computeFastPathId(path: ReadonlyArray<string | number>): string {
  for (let i = 0; i < path.length; i++) {
    const seg = path[i]!;
    if (typeof seg === "string" && seg.includes("\u0000")) {
      return JSON.stringify(path);
    }
  }
  let out = "";
  for (let i = 0; i < path.length; i++) {
    if (i > 0) out += "\u0000";
    const seg = path[i]!;
    out += typeof seg === "number" ? `#${seg}` : `s${seg}`;
  }
  return out;
}

function computeLineStarts(text: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineColumn(
  offset: number,
  lineStarts: readonly number[]
): { line: number; column: number } {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const midStart = lineStarts[mid] ?? 0;
    if (midStart <= offset) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const lineIndex = Math.max(0, high);
  const lineStart = lineStarts[lineIndex] ?? 0;
  return {
    line: lineIndex + 1,
    column: offset - lineStart + 1,
  };
}
