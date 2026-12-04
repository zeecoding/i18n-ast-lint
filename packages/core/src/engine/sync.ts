import {
  applyEdits,
  findNodeAtLocation,
  modify,
  parseTree,
} from "jsonc-parser";
import { detectJsonFormatting } from "./fixer.js";

export interface SyncMissingEntry {
  key: string;
  jsonPath: readonly (string | number)[];
  baseValue: string;
}

export interface SyncOptions {
  /** Placeholder template for newly inserted keys. Supports `{{value}}` token (default: `""`). */
  placeholder?: string;
  /** Copy the base locale string verbatim instead of inserting an empty/placeholder string. */
  copyBase?: boolean;
}

/**
 * Format-preserving JSON missing-key scaffolder powered by `jsonc-parser`.
 *
 * Inserts missing keys into `targetRawJson` using each entry's exact `jsonPath`
 * (preserving literal-dot keys, indentation, EOL style, and existing sibling order),
 * while never overwriting existing keys.
 */
export function syncMissingKeys(
  targetRawJson: string,
  missingEntries: readonly SyncMissingEntry[],
  options?: SyncOptions
): string {
  if (missingEntries.length === 0) {
    return targetRawJson;
  }

  let currentText = targetRawJson.trim().length === 0 ? "{}\n" : targetRawJson;
  const formattingOptions = detectJsonFormatting(currentText);

  for (const entry of missingEntries) {
    if (entry.jsonPath.length === 0) continue;

    const pathSegments = [...entry.jsonPath];
    const tree = parseTree(currentText);
    if (tree && findNodeAtLocation(tree, pathSegments) !== undefined) {
      continue;
    }

    const insertValue = computeSyncValue(entry.baseValue, options);
    const edits = modify(currentText, pathSegments, insertValue, {
      formattingOptions,
    });

    if (edits.length > 0) {
      currentText = applyEdits(currentText, edits);
    }
  }

  return currentText;
}

function computeSyncValue(baseValue: string, options?: SyncOptions): string {
  if (options?.copyBase) {
    return baseValue;
  }
  if (options?.placeholder !== undefined) {
    return options.placeholder.replace(/\{\{value\}\}/g, baseValue);
  }
  return "";
}
