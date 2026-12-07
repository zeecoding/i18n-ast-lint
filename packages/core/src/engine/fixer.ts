import {
  findNodeAtLocation,
  parseTree,
  type FormattingOptions,
  type Node as JsonNode,
  type ParseError,
} from "jsonc-parser";
import { flattenLocale } from "../locales/flattener.js";

interface TextDeleteRange {
  start: number;
  end: number;
}

/**
 * Format-preserving JSON dead-key pruner.
 *
 * Accepts either dot-separated key strings or exact `jsonPath: readonly (string | number)[]` tuples.
 * Resolves string keys to their exact `jsonPath` via `flattenLocale(rawJson)` so keys containing literal
 * dots (e.g. `"auth.v2": { "login.button": "Sign in" }`) are pruned accurately.
 * Skips ambiguous string-only deletion if the key collides across distinct JSON paths.
 *
 * Parses the JSON AST once, cascades deletions upward through any parent objects/arrays that become
 * completely empty, computes minimal non-overlapping text edit ranges, and applies them in a single pass.
 */
export function pruneUnusedKeys(
  rawJson: string,
  unusedKeys: ReadonlyArray<string | readonly (string | number)[]>,
  keySeparator = "."
): string {
  if (unusedKeys.length === 0) {
    return rawJson;
  }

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

  const treeErrors: ParseError[] = [];
  const root = parseTree(rawJson, treeErrors, {
    allowTrailingComma: false,
    disallowComments: true,
  });
  if (treeErrors.length > 0 || !root || root.type !== "object") {
    return rawJson;
  }

  // Map each parent container node ("object" or "array") -> Set of direct child AST nodes to remove
  const deletedByContainer = new Map<JsonNode, Set<JsonNode>>();
  const deletedRemovableNodes = new Set<JsonNode>();

  const markRemovableInContainer = (
    container: JsonNode,
    removable: JsonNode
  ): void => {
    let set = deletedByContainer.get(container);
    if (!set) {
      set = new Set<JsonNode>();
      deletedByContainer.set(container, set);
    }
    set.add(removable);
    deletedRemovableNodes.add(removable);
  };

  for (const pathSegments of targetPaths) {
    if (pathSegments.length === 0) continue;
    const targetNode = findNodeAtLocation(root, pathSegments);
    if (!targetNode) continue;

    // Inside objects, the removable AST node is the enclosing "property" node; inside arrays, the element itself.
    const removable =
      targetNode.parent?.type === "property" ? targetNode.parent : targetNode;
    const container = removable.parent;
    if (
      !container ||
      (container.type !== "object" && container.type !== "array")
    ) {
      continue;
    }
    markRemovableInContainer(container, removable);
  }

  if (deletedByContainer.size === 0) {
    return rawJson;
  }

  // Cascade upward: any non-root object/array whose children are ALL scheduled for deletion
  // is removed from its own parent container instead of emitting empty `{}` / `[]`.
  const worklist: JsonNode[] = Array.from(deletedByContainer.keys());
  const inWorklist = new Set<JsonNode>(worklist);
  const emptiedContainers = new Set<JsonNode>();

  while (worklist.length > 0) {
    const container = worklist.pop()!;
    inWorklist.delete(container);
    if (container === root) continue;
    if (emptiedContainers.has(container)) continue;

    const deletedSet = deletedByContainer.get(container);
    const totalChildren = container.children?.length ?? 0;
    if (!deletedSet || totalChildren === 0 || deletedSet.size < totalChildren) {
      continue;
    }

    // All children of `container` are deleted -> remove `container` from its parent
    emptiedContainers.add(container);
    const removableSelf =
      container.parent?.type === "property" ? container.parent : container;
    const grandParent = removableSelf.parent;
    if (
      grandParent &&
      (grandParent.type === "object" || grandParent.type === "array")
    ) {
      markRemovableInContainer(grandParent, removableSelf);
      if (!inWorklist.has(grandParent)) {
        worklist.push(grandParent);
        inWorklist.add(grandParent);
      }
    }
  }

  // Check if root itself became completely empty
  const rootDeleted = deletedByContainer.get(root);
  const rootTotal = root.children?.length ?? 0;
  if (rootDeleted && rootTotal > 0 && rootDeleted.size >= rootTotal) {
    const trailingMatch = /(\r?\n)+$/.exec(rawJson);
    return `{}${trailingMatch ? trailingMatch[0] : ""}`;
  }

  // Compute non-overlapping deletion ranges from remaining containers (skipping any container
  // that was emptied or lies inside an ancestor node already marked for deletion).
  const edits: TextDeleteRange[] = [];

  for (const [container, deletedSet] of deletedByContainer.entries()) {
    if (emptiedContainers.has(container)) continue;
    if (hasDeletedAncestor(container, deletedRemovableNodes)) continue;

    const children = container.children ?? [];
    if (children.length === 0) continue;

    const delIndices: number[] = [];
    for (let i = 0; i < children.length; i++) {
      if (deletedSet.has(children[i]!)) {
        delIndices.push(i);
      }
    }
    if (delIndices.length === 0) continue;

    // Container must have >= 1 surviving child (otherwise it would have emptied & cascaded above)
    let runStart = delIndices[0]!;
    let runEnd = runStart;

    const emitRun = (startIdx: number, endIdx: number): void => {
      if (endIdx < children.length - 1) {
        // Has a following sibling: delete from start of first deleted child through start of next surviving child
        // (includes the trailing comma and inter-sibling indentation).
        const first = children[startIdx]!;
        const nextSibling = children[endIdx + 1]!;
        edits.push({ start: first.offset, end: nextSibling.offset });
      } else if (startIdx > 0) {
        // Trailing run with a surviving previous sibling: delete from end of previous sibling
        // through end of last deleted child (includes the preceding comma and whitespace).
        const prevSibling = children[startIdx - 1]!;
        const last = children[endIdx]!;
        edits.push({
          start: prevSibling.offset + prevSibling.length,
          end: last.offset + last.length,
        });
      }
    };

    for (let k = 1; k < delIndices.length; k++) {
      const idx = delIndices[k]!;
      if (idx === runEnd + 1) {
        runEnd = idx;
      } else {
        emitRun(runStart, runEnd);
        runStart = idx;
        runEnd = idx;
      }
    }
    emitRun(runStart, runEnd);
  }

  if (edits.length === 0) {
    return rawJson;
  }

  edits.sort((a, b) => a.start - b.start || a.end - b.end);

  const chunks: string[] = [];
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start < cursor || edit.end < edit.start) {
      throw new Error(
        "pruneUnusedKeys encountered overlapping deletion ranges; aborting mutation."
      );
    }
    chunks.push(rawJson.slice(cursor, edit.start));
    cursor = edit.end;
  }
  chunks.push(rawJson.slice(cursor));
  const currentText = chunks.join("");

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

function hasDeletedAncestor(
  node: JsonNode,
  deletedRemovables: ReadonlySet<JsonNode>
): boolean {
  let current: JsonNode | undefined = node;
  while (current) {
    if (deletedRemovables.has(current)) {
      return true;
    }
    current = current.parent;
  }
  return false;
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
