export interface InterpolationAnalysis {
  vars: string[];
  richTextTags: string[];
  syntaxErrors: string[];
}

/**
 * Extracts sorted unique interpolation placeholder variable names from a translation string.
 *
 * Supports:
 * 1. i18next double/triple-brace syntax: `{{name}}`, `{{- html}}`, `{{{raw}}}`, `{{ count, number }}`, `{{user.firstName}}`
 * 2. ICU / next-intl / react-intl single-brace syntax: `{name}`, `{user.name}`, `{count, plural, one {# item} other {# items}}`
 *
 * Ignores escaped braces (`\{var\}`, `'{var}'`) and ICU inner `#` tokens.
 */
export function extractInterpolationVars(translation: string): string[] {
  return analyzeInterpolation(translation).vars;
}

/**
 * Full interpolation & ICU analysis returning sorted unique placeholder variable names,
 * rich-text XML/JSX tag names (`<link>`, `<bold/>`), and any detected ICU/brace syntax errors.
 */
export function analyzeInterpolation(translation: string): InterpolationAnalysis {
  if (!translation) {
    return { vars: [], richTextTags: [], syntaxErrors: [] };
  }

  const richTextTags = extractRichTextTags(translation);

  if (!translation.includes("{") && !translation.includes("}")) {
    return { vars: [], richTextTags, syntaxErrors: [] };
  }

  const syntaxErrors: string[] = [];

  // Strip ICU quoted literal segments like '{notAVar}' (preserving '' and validating unclosed quote)
  const { stripped: withoutQuotedLiterals, unclosedQuote } =
    stripIcuQuotedLiterals(translation);
  if (unclosedQuote) {
    syntaxErrors.push("Unclosed ICU single-quote escape ('{... )");
  }

  // Strip backslash-escaped braces \{ and \}
  const sanitized = withoutQuotedLiterals.replace(/\\[{}]/g, "  ");

  const vars = new Set<string>();

  // 1. Extract triple-brace and double-brace i18next placeholders:
  //    {{{var}}}, {{- var}}, {{ varName }}, {{ varName, format }}
  const tripleBraceRegex = /\{\{\{\s*-?\s*([a-zA-Z0-9_.-]+)\s*\}\}\}/g;
  let working = sanitized.replace(tripleBraceRegex, (_match, varName: string) => {
    const clean = varName.trim();
    if (clean.length > 0) {
      vars.add(clean);
    }
    return " ";
  });

  const doubleBraceRegex = /\{\{\s*-?\s*([a-zA-Z0-9_.-]+)\s*(?:,[^}]*)?\}\}/g;
  working = working.replace(doubleBraceRegex, (_match, varName: string) => {
    const clean = varName.trim();
    if (clean.length > 0) {
      vars.add(clean);
    }
    return " ";
  });

  // 1b. Strip i18next nesting calls like `$t(day, {"count":   })` so embedded JSON option braces
  //     do not trigger false ICU syntax errors after double-brace placeholders are extracted.
  if (working.includes("$t(")) {
    working = stripI18nextNestingCalls(working);
  }

  // 2. Extract single-brace ICU placeholders (including nested plural/select/selectordinal blocks)
  extractIcuVariables(working, vars, syntaxErrors);

  return {
    vars: Array.from(vars).sort(),
    richTextTags,
    syntaxErrors,
  };
}

function stripI18nextNestingCalls(input: string): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    if (input.startsWith("$t(", i)) {
      let depth = 1;
      let j = i + 3;
      while (j < input.length && depth > 0) {
        if (input[j] === "(") depth++;
        else if (input[j] === ")") depth--;
        j++;
      }
      out += " ";
      i = j;
    } else {
      out += input[i];
      i++;
    }
  }
  return out;
}

function extractRichTextTags(input: string): string[] {
  if (!input.includes("<")) return [];
  const opened = new Set<string>();
  const closed = new Set<string>();
  const selfClosing = new Set<string>();

  const tagRegex = /<\/?([a-zA-Z][a-zA-Z0-9_-]*)(?:\s[^<>]*)?\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(input)) !== null) {
    const full = match[0];
    const name = match[1];
    if (!name) continue;
    if (full.startsWith("</")) {
      closed.add(name);
    } else if (full.endsWith("/>")) {
      selfClosing.add(name);
    } else {
      opened.add(name);
    }
  }

  const tags = new Set<string>(selfClosing);
  for (const name of opened) {
    if (closed.has(name)) {
      tags.add(name);
    }
  }
  return Array.from(tags).sort();
}

function stripIcuQuotedLiterals(input: string): {
  stripped: string;
  unclosedQuote: boolean;
} {
  let result = "";
  let i = 0;
  let unclosedQuote = false;

  while (i < input.length) {
    const ch = input[i];
    if (ch === "'") {
      const next = input[i + 1];
      if (next === "'") {
        result += "  ";
        i += 2;
        continue;
      }
      // Treat single-quote before '{' as an ICU escape ONLY when not followed by another '{'
      // (so i18next double/triple-brace placeholders like '{{appName}}' remain intact).
      if ((next === "{" && input[i + 2] !== "{") || next === "}") {
        i++;
        let closed = false;
        while (i < input.length) {
          if (input[i] === "'" && input[i + 1] === "'") {
            i += 2;
            continue;
          }
          if (input[i] === "'") {
            i++;
            closed = true;
            break;
          }
          i++;
        }
        if (!closed) {
          unclosedQuote = true;
        }
        continue;
      }
    }
    result += ch;
    i++;
  }
  return { stripped: result, unclosedQuote };
}

const ICU_SIMPLE_OR_HEADER_REGEX = /^\{\s*([a-zA-Z0-9_.-]+)\s*(?:,([\s\S]*))?\}$/;

function extractIcuVariables(
  text: string,
  vars: Set<string>,
  syntaxErrors: string[]
): void {
  let i = 0;
  while (i < text.length) {
    if (text[i] === "{") {
      const end = findMatchingClosingBrace(text, i);
      if (end === -1) {
        syntaxErrors.push(`Unclosed '{' placeholder starting at index ${i}`);
        i++;
        continue;
      }
      const block = text.slice(i, end + 1);
      parseIcuBlock(block, vars, syntaxErrors);
      i = end + 1;
    } else if (text[i] === "}") {
      syntaxErrors.push(`Unmatched '}' brace at index ${i}`);
      i++;
    } else {
      i++;
    }
  }
}

function parseIcuBlock(
  block: string,
  vars: Set<string>,
  syntaxErrors: string[]
): void {
  const inner = block.slice(1, -1).trim();
  if (inner.length === 0) {
    syntaxErrors.push("Empty '{}' placeholder");
    return;
  }

  const match = ICU_SIMPLE_OR_HEADER_REGEX.exec(block);
  if (!match) {
    syntaxErrors.push(`Malformed ICU placeholder "${block}"`);
    return;
  }

  const varName = match[1];
  const rest = match[2];

  if (varName) {
    vars.add(varName);
  }

  if (rest !== undefined) {
    scanIcuComplexBody(rest, vars, syntaxErrors, block);
  }
}

function scanIcuComplexBody(
  rest: string,
  vars: Set<string>,
  syntaxErrors: string[],
  fullBlock: string
): void {
  const firstComma = rest.indexOf(",");
  const formatTypeRaw =
    firstComma === -1 ? rest.trim() : rest.slice(0, firstComma).trim();
  const formatType = formatTypeRaw.toLowerCase();

  if (
    formatType !== "plural" &&
    formatType !== "select" &&
    formatType !== "selectordinal"
  ) {
    return;
  }

  if (firstComma === -1) {
    syntaxErrors.push(
      `ICU ${formatType} block "${fullBlock}" is missing selector branches`
    );
    return;
  }

  const branchesText = rest.slice(firstComma + 1);
  let i = 0;
  let hasOtherClause = false;
  let branchCount = 0;

  while (i < branchesText.length) {
    // Skip whitespace
    while (i < branchesText.length && /\s/.test(branchesText[i]!)) {
      i++;
    }
    if (i >= branchesText.length) break;

    // Read selector or option token (e.g., "offset:1", "=0", "one", "other")
    const tokenStart = i;
    while (
      i < branchesText.length &&
      branchesText[i] !== "{" &&
      branchesText[i] !== "}" &&
      !/\s/.test(branchesText[i]!)
    ) {
      i++;
    }
    const token = branchesText.slice(tokenStart, i);

    if (
      (formatType === "plural" || formatType === "selectordinal") &&
      /^offset:\d+$/i.test(token)
    ) {
      continue;
    }

    while (i < branchesText.length && /\s/.test(branchesText[i]!)) {
      i++;
    }

    if (branchesText[i] !== "{") {
      if (token.length > 0) {
        syntaxErrors.push(
          `ICU ${formatType} selector "${token}" is missing '{...}' branch body`
        );
      }
      if (i < branchesText.length && branchesText[i] === "}") {
        syntaxErrors.push(`Unexpected '}' inside ICU ${formatType} block`);
        i++;
      } else {
        break;
      }
      continue;
    }

    const end = findMatchingClosingBrace(branchesText, i);
    if (end === -1) {
      syntaxErrors.push(`Unclosed '{' branch in ICU ${formatType} block`);
      break;
    }

    if (token === "other") {
      hasOtherClause = true;
    }
    branchCount++;

    const branchInner = branchesText.slice(i + 1, end);
    extractIcuVariables(branchInner, vars, syntaxErrors);
    i = end + 1;
  }

  if (branchCount === 0) {
    syntaxErrors.push(`ICU ${formatType} block has no branch clauses`);
  } else if (!hasOtherClause) {
    syntaxErrors.push(
      `ICU ${formatType} block is missing required "other" branch`
    );
  }
}

function findMatchingClosingBrace(text: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}
