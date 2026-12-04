import ts from "typescript";

export interface ProtectedPrefixDirective {
  prefix: string;
  line: number;
  column: number;
}

export interface FileDirectives {
  disabledLines: Set<number>;
  protectedPrefixes: ProtectedPrefixDirective[];
}

const DISABLE_NEXT_LINE_MARKER = "i18n-ast-lint-disable-next-line";
const PROTECT_MARKER = "i18n-ast-lint-protect";

/**
 * Parses inline `i18n-ast-lint-disable-next-line` and `i18n-ast-lint-protect <prefix,...>`
 * comments from a `ts.SourceFile` (supports both TS `//`, `/* *\/`, and JSX `{/* *\/}` comments).
 */
export function extractFileDirectives(sourceFile: ts.SourceFile): FileDirectives {
  const text = sourceFile.text;
  const disabledLines = new Set<number>();
  const protectedPrefixes: ProtectedPrefixDirective[] = [];

  // Fast path: skip AST comment walk if file contains no directive marker
  if (!text.includes("i18n-ast-lint-")) {
    return { disabledLines, protectedPrefixes };
  }

  const seenOffsets = new Set<number>();

  const processCommentRange = (range: ts.CommentRange): void => {
    if (seenOffsets.has(range.pos)) return;
    seenOffsets.add(range.pos);

    const raw = text.slice(range.pos, range.end);
    if (!raw.includes("i18n-ast-lint-")) return;

    // Strip comment delimiters (`//`, `/*`, `*/`)
    const body = raw
      .replace(/^\/\//, "")
      .replace(/^\/\*/, "")
      .replace(/\*\/$/, "")
      .trim();

    if (body.includes(DISABLE_NEXT_LINE_MARKER)) {
      const endPos = sourceFile.getLineAndCharacterOfPosition(range.end);
      // 1-indexed line of the comment's end + 1 = next line
      disabledLines.add(endPos.line + 2);
    }

    const protectRegex = /i18n-ast-lint-protect\s+([^\r\n]+)/g;
    let match: RegExpExecArray | null;
    while ((match = protectRegex.exec(body)) !== null) {
      const argText = match[1]?.trim();
      if (!argText) continue;

      const startPos = sourceFile.getLineAndCharacterOfPosition(range.pos);
      const tokens = argText.split(/[\s,]+/).filter(Boolean);
      for (const token of tokens) {
        const cleaned = token.endsWith("*") ? token.slice(0, -1) : token;
        if (cleaned.length > 0) {
          protectedPrefixes.push({
            prefix: cleaned,
            line: startPos.line + 1,
            column: startPos.character + 1,
          });
        }
      }
    }
  };

  const visit = (node: ts.Node): void => {
    const leading = ts.getLeadingCommentRanges(text, node.pos);
    if (leading) {
      for (const r of leading) {
        processCommentRange(r);
      }
    }
    const trailing = ts.getTrailingCommentRanges(text, node.end);
    if (trailing) {
      for (const r of trailing) {
        processCommentRange(r);
      }
    }
    // JSX comment `{/* ... */}` is parsed as an empty `JsxExpression` whose comment sits inside `node.pos..node.end`
    if (ts.isJsxExpression(node) && !node.expression) {
      const innerPos = node.getStart(sourceFile) + 1;
      const innerTrailing = ts.getTrailingCommentRanges(text, innerPos);
      if (innerTrailing) {
        for (const r of innerTrailing) {
          processCommentRange(r);
        }
      }
      const innerLeading = ts.getLeadingCommentRanges(text, innerPos);
      if (innerLeading) {
        for (const r of innerLeading) {
          processCommentRange(r);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return { disabledLines, protectedPrefixes };
}
