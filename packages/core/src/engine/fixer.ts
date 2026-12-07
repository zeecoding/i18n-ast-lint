import {
  applyEdits,
  findNodeAtLocation,
  modify,
  parseTree,
  type FormattingOptions,
  type ParseError,
} from "jsonc-parser";
import { flattenLocale } from "../locales/flattener.js";

/**
 * Format-preserving JSON dead-key pruner powered by `jsonc-parser`.
 *
 * Accepts either dot-separated key strings or exact `jsonPath: readonly (string | number)[]` tuples.
 * When given string keys, resolves each key's exact `jsonPath` from `flattenLocale(rawJson)`
 * so keys containing literal dots (e.g. `"auth.v2": { "login.button": "Sign in" }`) are pruned accurately.
 * Skips ambiguous string-only deletion if the key collides across distinct JSON paths (require exact `jsonPath`).
 * Also removes any parent objects that become empty (`{}`) after pruning.
 */
export function pruneUnusedKeys(
  rawJson: string,
  unusedKeys: ReadonlyArray<string | readonly (string | number)[]>,
  keySeparator = "."
): string {
  if (unusedKeys.length === 0) {
    return rawJson;
  }

  const formattingOptions = detectJsonFormatting(rawJson);
  const flattened = flattenLocale(rawJson, { keySeparator });
  const collidingKeys = new Set(
    flattened.collisions?.map((c) => c.key) ?? []
  );

  // Resolve each unused item to its exact jsonPath: Array<string | number>
  const targetPaths: Array<Array<string | number>> = [];
  const seenPathIds = new Set<string>();

  for (const item of unusedKeys) {
    let resolvedPath: Array<string | number> | undefined;
    if (typeof item === "string") {
      if (collidingKeys.has(item)) {
        // Refuse ambiguous string-only deletion when multiple distinct JSON paths share this flattened key
        continue;
      }
      const entry = flattened.entries[item];
      if (entry) {
        resolvedPath = [...entry.jsonPath];
      } else {
        resolvedPath = item.split(keySeparator);
      }
    } else if (Array.isArray(item) && item.length > 0) {
      resolvedPath = [...item];
    }

    if (resolvedPath && resolvedPath.length > 0) {
      const pathId = JSON.stringify(resolvedPath);
      if (!seenPathIds.has(pathId)) {
        seenPathIds.add(pathId);
        targetPaths.push(resolvedPath);
      }
    }
  }

  if (targetPaths.length === 0) {
    return rawJson;
  }

  // Sort paths so numeric array indices at any depth are deleted in descending index order,
  // preventing index shifts when deleting multiple elements or nested properties of array items.
  targetPaths.sort(comparePathsForSafeDeletion);

  let currentText = rawJson;

  for (const pathSegments of targetPaths) {
    if (pathSegments.length === 0) continue;

    const treeBefore = parseTree(currentText);
    if (!treeBefore || !findNodeAtLocation(treeBefore, pathSegments)) {
      continue;
    }

    // Only check for empty parent cleanup after deletion if the immediate parent has <= 1 child
    let mightEmptyParent = false;
    if (pathSegments.length > 1) {
      const parentBefore = findNodeAtLocation(
        treeBefore,
        pathSegments.slice(0, -1)
      );
      mightEmptyParent =
        Boolean(parentBefore) &&
        (!parentBefore!.children || parentBefore!.children.length <= 1);
    }

    const edits = modify(currentText, pathSegments, undefined, {
      formattingOptions,
    });
    if (edits.length > 0) {
      currentText = applyEdits(currentText, edits);
    }

    if (!mightEmptyParent) {
      continue;
    }

    // Walk up parent path segments; if a parent object or array is now empty (`{}`), remove the parent property too
    for (let depth = pathSegments.length - 1; depth >= 1; depth--) {
      const parentPath = pathSegments.slice(0, depth);
      const tree = parseTree(currentText);
      if (!tree) break;

      const parentNode = findNodeAtLocation(tree, parentPath);
      if (
        parentNode &&
        (parentNode.type === "object" || parentNode.type === "array") &&
        (!parentNode.children || parentNode.children.length === 0)
      ) {
        const parentEdits = modify(currentText, parentPath, undefined, {
          formattingOptions,
        });
        if (parentEdits.length > 0) {
          currentText = applyEdits(currentText, parentEdits);
        }
      } else {
        break;
      }
    }
  }

  const rootErrors: ParseError[] = [];
  const rootAfter = parseTree(currentText, rootErrors, {
    allowTrailingComma: false,
    disallowComments: true,
  });
  if (rootErrors.length > 0 || !rootAfter || rootAfter.type !== "object") {
    throw new Error("pruneUnusedKeys produced invalid JSON output; aborting mutation.");
  }

  if (!rootAfter.children || rootAfter.children.length === 0) {
    const trailingMatch = /(\r?\n)+$/.exec(rawJson);
    return `{}${trailingMatch ? trailingMatch[0] : ""}`;
  }

  return currentText;
}

function comparePathsForSafeDeletion(
  a: ReadonlyArray<string | number>,
  b: ReadonlyArray<string | number>
): number {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i++) {
    const sa = a[i]!;
    const sb = b[i]!;
    if (sa === sb) continue;
    if (typeof sa === "number" && typeof sb === "number") {
      return sb - sa;
    }
    if (typeof sa === "number") return -1;
    if (typeof sb === "number") return 1;
    return String(sa).localeCompare(String(sb));
  }
  return b.length - a.length;
}

export function detectJsonFormatting(rawJson: string): FormattingOptions {
  const eol = rawJson.includes("\r\n") ? "\r\n" : "\n";
  const lines = rawJson.split(/\r?\n/);

  for (const line of lines) {
    if (line.startsWith("\t")) {
      return {
        insertSpaces: false,
        tabSize: 1,
        eol,
      };
    }
    const spaceMatch = /^( +)\S/.exec(line);
    if (spaceMatch?.[1]) {
      return {
        insertSpaces: true,
        tabSize: spaceMatch[1].length,
        eol,
      };
    }
  }

  return {
    insertSpaces: true,
    tabSize: 2,
    eol,
  };
}
