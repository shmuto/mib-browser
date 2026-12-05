/**
 * Simple MIB Parser
 * Not a complete SMI/ASN.1 parser, but extracts basic OBJECT-TYPE and OID definitions
 */

import type { MibNode } from '../types/mib';

// Shared immutable empty array for leaf nodes so filtering does not allocate a
// fresh `[]` for every leaf in the tree.
const EMPTY_CHILDREN: MibNode[] = Object.freeze([]) as unknown as MibNode[];

// Reusable 2-slot tuple for detaching substrings from large source buffers.
// V8 creates SlicedStrings for slices >= 13 chars (and JSC shares substrings
// too), which pins the entire 50 KB–2 MB MIB source and its masked copy in
// memory for as long as any extracted name, syntax, or description survives.
// Joining a 2-element tuple allocates a single exact-length flat string with
// no back-pointer to the parent buffer.
const DETACH_PAIR: [string, string] = ['', ''];

function detachString(s: string): string {
  if (s.length < 2) return s;
  DETACH_PAIR[0] = s[0];
  DETACH_PAIR[1] = s.slice(1);
  const result = DETACH_PAIR.join('');
  DETACH_PAIR[0] = '';
  DETACH_PAIR[1] = '';
  return result;
}

/**
 * Trim leading/trailing whitespace and collapse internal whitespace runs to a
 * single space, returning a flat string detached from the source MIB text.
 *
 * `String.prototype.replace(/\s+/g, ' ')` builds deep V8 ConsString trees
 * (retaining >130 MB on 62k descriptions); `split(/\s+/).join(' ')` allocates
 * a single exact-length flat string directly and is ~2.5x faster.
 */
function collapseWhitespace(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const parts = trimmed.split(/\s+/);
  if (parts.length === 1) return detachString(parts[0]);
  return parts.join(' ');
}

type StringInterner = (value: string) => string;

function createStringInterner(): StringInterner {
  const table = new Map<string, string>();
  return (value: string): string => {
    if (!value) return '';
    const existing = table.get(value);
    if (existing !== undefined) return existing;
    const detached = detachString(value);
    table.set(detached, detached);
    return detached;
  };
}

/**
 * Extract the MIB module name from content that has already had comments removed.
 *
 * Callers strip comments first because the module name and DEFINITIONS are
 * often separated by one, as in
 *   FROGFOOT-RESOURCES-MIB
 *   -- -*- mib -*-
 *   DEFINITIONS ::= BEGIN
 */
function extractMibNameFromCleaned(cleanedContent: string): string | null {
  // Look for pattern like "IF-MIB DEFINITIONS ::= BEGIN".
  // ASN.1 allows a tagging clause between the two, so those keywords are
  // spelled out. They are spelled out rather than skipped with something like
  // `[^;]*?`, which would make this quadratic in the length of a file that
  // never matches - and the file comes from the user.
  // The leading indent is matched with [ \t]* rather than \s*: with `m`, `^`
  // already matches at every line start, so \s* bought nothing - but it could
  // run across every blank line in the file from each of those starts, which is
  // quadratic on a file that is all comments (they become blank lines here) and
  // never matches. That file comes from the user.
  const definitionsMatch = cleanedContent.match(
    /^[ \t]*([A-Z][A-Za-z0-9-]*)\s+DEFINITIONS(?:\s+(?:AUTOMATIC|IMPLICIT|EXPLICIT)\s+TAGS)?(?:\s+EXTENSIBILITY\s+IMPLIED)?\s*::=/m
  );
  if (definitionsMatch) {
    return detachString(definitionsMatch[1]);
  }
  return null;
}

/**
 * Validate if content is a valid MIB file
 * @param content File content to validate
 * @returns Object with isValid flag and error message if invalid
 */
export function validateMibContent(content: string): { isValid: boolean; mibName?: string; error?: string } {
  // Checks run against the comment-stripped text, so a keyword that only
  // appears in a comment does not make a file look like a MIB
  const cleanedContent = removeComments(content);

  // Check 1: Must have MIB module definition (MODULE-NAME DEFINITIONS ::= BEGIN)
  const mibName = extractMibNameFromCleaned(cleanedContent);
  if (!mibName) {
    return {
      isValid: false,
      error: 'Invalid MIB file: Missing module definition (MODULE-NAME DEFINITIONS ::= BEGIN)',
    };
  }

  // Check 2: Must have BEGIN keyword
  if (!/\bBEGIN\b/i.test(cleanedContent)) {
    return {
      isValid: false,
      error: 'Invalid MIB file: Missing BEGIN keyword',
    };
  }

  // Check 3: Must have END keyword
  if (!/\bEND\b/i.test(cleanedContent)) {
    return {
      isValid: false,
      error: 'Invalid MIB file: Missing END keyword',
    };
  }

  // There is deliberately no "must define something" check. A module that
  // defines nothing is still a module: RFC-1212 as shipped in most MIB
  // collections has its whole body commented out, and macro-only modules
  // define constructs this parser does not model. Such a file contributes no
  // nodes and shows a node count of 0, which says everything a rejection would
  // - without making a bulk upload of a standard MIB directory look broken.

  return { isValid: true, mibName };
}

/**
 * Extract identifiers and source MIBs from IMPORTS block
 * @param content MIB file content
 * @returns Map of imported identifiers to their source MIB names
 */
function extractImports(content: string, intern: StringInterner): Map<string, string> {
  const imports = new Map<string, string>();

  // Find IMPORTS block
  const clause = findImportsClause(content);
  if (!clause) return imports;

  const importsBlock = clause.body;

  // Split by "FROM module-name" pattern
  // Example: "aristaProducts FROM ARISTA-SMI-MIB"
  const fromPattern = /FROM\s+([\w\-]+)/gi;

  // Identify FROM positions and pair with preceding identifiers
  let currentPos = 0;
  let match;

  while ((match = fromPattern.exec(importsBlock)) !== null) {
    const moduleName = intern(match[1]);
    const endPos = match.index;

    // Get text from end of last FROM to current FROM
    const identifiersText = importsBlock.substring(currentPos, endPos);

    // Extract identifiers (split by comma and newline, remove whitespace)
    const identifiers = identifiersText
      .split(/[,\n]/)
      .map(id => id.trim())
      .filter(id => id && id !== 'FROM' && !/^[\s\n]*$/.test(id));

    // Associate each identifier with source MIB name
    identifiers.forEach(identifier => {
      imports.set(detachString(identifier), moduleName);
    });

    // Update next search start position (after FROM module-name)
    currentPos = match.index + match[0].length;
  }

  return imports;
}

/**
 * Whether every double quote in the text is matched by a closing one.
 *
 * The scanners below track string literals so that MIB text is not mistaken
 * for syntax. A file with an odd number of quotes would leave them stuck
 * inside a string for the rest of the file, so they fall back to the older,
 * quote-blind behaviour instead - a malformed file should parse no worse
 * than it did before.
 */
function hasBalancedQuotes(content: string): boolean {
  let count = 0;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 34 /* " */) count++;
  }
  return count % 2 === 0;
}

/**
 * Remove comments
 *
 * Per RFC 2578 a comment starts at `--` and ends at the next `--` or at the end
 * of the line, whichever comes first - so `SYNTAX INTEGER -- seconds -- (0..60)`
 * is a type with a comment in the middle of it, not a type with its constraint
 * commented away.
 *
 * Two things that look like comment markers are not treated as a closing pair:
 *
 * - `--` inside a quoted string. DESCRIPTION text regularly contains one,
 *   either as a dash in prose or as a row of them drawing a table, and cutting
 *   the line there would take the closing quote with it and swallow the rest of
 *   the definition.
 * - A run of three or more hyphens, which opens a comment that runs to the end
 *   of the line. Strict ASN.1 would pair the hyphens off two at a time and read
 *   whatever follows as code - which turns `---- someObject OBJECT-TYPE`, the
 *   ordinary way of commenting a block out, back into a definition, and leaves
 *   the text of a `-------- Section --------` banner in the token stream.
 */
function removeComments(content: string): string {
  let nextDash = content.indexOf('--');
  if (nextDash === -1) return content;

  const parts: string[] = [];
  let copiedFrom = 0;
  let nextQuote = content.indexOf('"');

  // Jump directly between comment starts (`--`) and string boundaries (`"`)
  // using native indexOf instead of inspecting every character in JS.
  while (nextDash !== -1) {
    if (nextQuote !== -1 && nextQuote < nextDash) {
      const closeQuote = content.indexOf('"', nextQuote + 1);
      if (closeQuote === -1) {
        // Unbalanced quotes: strip comments the old way rather than treat the
        // remainder of the file as one long string
        return content.replace(/--[^\n]*/g, '');
      }
      const afterString = closeQuote + 1;
      nextQuote = content.indexOf('"', afterString);
      if (nextDash < afterString) {
        nextDash = content.indexOf('--', afterString);
      }
      continue;
    }

    let lineEnd = content.indexOf('\n', nextDash);
    if (lineEnd === -1) lineEnd = content.length;

    // A run of three or more hyphens comments out the rest of the line
    let hyphens = 2;
    while (content.charCodeAt(nextDash + hyphens) === 45 /* - */) hyphens++;

    let end = lineEnd;
    if (hyphens === 2) {
      // Closing pair, if there is one before the line ends
      const closing = content.indexOf('--', nextDash + 2);
      if (closing !== -1 && closing < lineEnd) {
        end = closing + 2;
      }
    }

    parts.push(content.slice(copiedFrom, nextDash));
    copiedFrom = end;
    // The newline is kept when the comment ran to the end of the line
    nextDash = content.indexOf('--', end);
    if (nextQuote !== -1 && nextQuote < end) {
      nextQuote = content.indexOf('"', end);
    }
  }

  // Verify any remaining quotes after the last comment are balanced too,
  // preserving the unbalanced-quote fallback behavior.
  while (nextQuote !== -1) {
    const closeQuote = content.indexOf('"', nextQuote + 1);
    if (closeQuote === -1) {
      return content.replace(/--[^\n]*/g, '');
    }
    nextQuote = content.indexOf('"', closeQuote + 1);
  }

  if (copiedFrom === 0) return content;
  parts.push(content.slice(copiedFrom));
  return parts.join('');
}

/**
 * Blank out `<NAME> MACRO ::= BEGIN ... END` blocks, keeping the newlines and
 * the length of the text.
 *
 * The SMI modules everyone loads - SNMPv2-SMI, SNMPv2-TC, SNMPv2-CONF,
 * RFC-1212, RFC-1215 - define the macros the other modules are written in, and
 * those definitions are not definitions of objects. Their bodies are full of
 * the same keywords real definitions use, and the declaration line pairs a
 * keyword with whatever word precedes it: in SNMPv2-SMI the `END` of one macro
 * sits above `OBJECT-IDENTITY MACRO ::=`, which was read as an object called
 * END whose assignment was the `::= { 0 0 }` of `zeroDotZero`, thirty lines
 * further down - inventing one node and swallowing another.
 *
 * @param content Text with comments already removed
 * @returns Text of the same length with macro bodies replaced by spaces
 */
function blankMacroDefinitions(content: string): string {
  if (!/\bMACRO\b/.test(content)) return content;

  const declaration = /^[ \t]*[A-Za-z][\w-]*[ \t]+MACRO[ \t]*::=/gim;
  let result = '';
  let copiedFrom = 0;
  let match;

  while ((match = declaration.exec(content)) !== null) {
    // The body runs to the END that closes the macro. ASN.1 macros do not nest,
    // so the first one after the declaration is the right one.
    const end = content.slice(match.index).search(/\bEND\b/);
    if (end === -1) break;

    const stop = match.index + end + 3;
    result += content.slice(copiedFrom, match.index);
    result += blankText(content.slice(match.index, stop));
    copiedFrom = stop;
    declaration.lastIndex = stop;
  }

  return copiedFrom === 0 ? content : result + content.slice(copiedFrom);
}

/**
 * Blank out the contents of every string literal, keeping the quotes, the
 * newlines and the length of the text.
 *
 * MIB descriptions quote example definitions - IF-MIB's `ifTestType` explains
 * itself with `noTest OBJECT IDENTIFIER ::= { 0 0 }` in the middle of a
 * sentence - and a pattern scanning the raw file reads those as definitions of
 * their own. Masking lets the same patterns run without seeing into strings,
 * and because the length is preserved, a match found in the masked copy maps
 * back to the real text by index, which is where the DESCRIPTION it belongs to
 * is read from.
 *
 * @param content Text with comments already removed
 * @returns Text of the same length with string contents replaced by spaces
 */
function maskStringLiterals(content: string): string {
  let pos = content.indexOf('"');
  if (pos === -1) return content;

  const parts: string[] = [];
  let copiedFrom = 0;

  while (pos !== -1) {
    const close = content.indexOf('"', pos + 1);
    if (close === -1) {
      // Unbalanced quotes: masking would blank the rest of the file
      return content;
    }

    // Copy up to and including the opening quote, then blank the body while
    // preserving newlines at their original offsets
    parts.push(content.slice(copiedFrom, pos + 1));

    let cur = pos + 1;
    let nl = content.indexOf('\n', cur);
    while (nl !== -1 && nl < close) {
      if (nl > cur) parts.push(spaces(nl - cur));
      parts.push('\n');
      cur = nl + 1;
      nl = content.indexOf('\n', cur);
    }
    if (cur < close) {
      parts.push(spaces(close - cur));
    }

    copiedFrom = close;
    pos = content.indexOf('"', close + 1);
  }

  parts.push(content.slice(copiedFrom));
  return parts.join('');
}

// Spaces to blank text with, grown as needed. Blanking a megabyte of
// descriptions a character at a time through a regex is most of what masking
// would otherwise cost.
let spacePad = ' '.repeat(1024);

function spaces(length: number): string {
  while (spacePad.length < length) spacePad += spacePad;
  return spacePad.slice(0, length);
}

/**
 * Replace every character with a space, except the newlines
 */
function blankText(text: string): string {
  if (!text.includes('\n')) return spaces(text.length);

  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) lines[i] = spaces(lines[i].length);
  return lines.join('\n');
}

/**
 * Locate the module's IMPORTS clause: the keyword through the semicolon that
 * ends it.
 *
 * The keyword is matched case-sensitively and only at the start of a line, so
 * that the word "imports" in a DESCRIPTION is not mistaken for the clause -
 * which used to delete everything from that description to the next semicolon,
 * silently dropping whatever objects were defined in between.
 */
function findImportsClause(content: string): { start: number; end: number; body: string } | null {
  const match = /^[ \t]*IMPORTS\b/m.exec(content);
  if (!match) return null;

  const bodyStart = match.index + match[0].length;
  const semicolon = content.indexOf(';', bodyStart);
  if (semicolon === -1) return null;

  return {
    start: match.index,
    end: semicolon + 1,
    body: content.slice(bodyStart, semicolon),
  };
}

/**
 * Remove the IMPORTS clause so its identifiers are not read as definitions
 */
function removeImportsClause(content: string): string {
  const clause = findImportsClause(content);
  if (!clause) return content;
  return content.slice(0, clause.start) + content.slice(clause.end);
}

/**
 * Cheap pre-check before running one of the expensive block patterns.
 * Those patterns scan the whole file with a lazy `[\s\S]*?`, so skipping the
 * ones whose keyword does not appear at all saves a full scan each.
 */
function containsKeyword(content: string, keyword: RegExp): boolean {
  return keyword.test(content);
}

// Keyword pre-checks (kept non-global so `test` has no lastIndex state)
const HAS_TEXTUAL_CONVENTION = /TEXTUAL-CONVENTION/i;
const HAS_TRAP_TYPE = /TRAP-TYPE/i;

const HEADER_NAME_PREFIX = /^[ \t]*([A-Za-z][\w-]*)[ \t]+$/;

/**
 * Extract OBJECT-TYPE definitions using the pre-masked text (where comments,
 * IMPORTS, MACRO bodies, and string literals are already blanked at matching
 * offsets) so we can jump straight to each header and its `::= { ... }`.
 *
 * Parses each block directly into `out` instead of retaining an intermediate
 * array of `{ text, masked }` slices for the whole file.
 */
function extractObjectTypes(
  content: string,
  masked: string,
  out: import('../types/mib').RawMibObject[],
  intern: StringInterner,
  fileName?: string
): void {
  const keywordRe = /\bOBJECT-TYPE\b/gi;
  let match: RegExpExecArray | null;

  while ((match = keywordRe.exec(masked)) !== null) {
    const lineStart = masked.lastIndexOf('\n', match.index - 1) + 1;
    const nameMatch = HEADER_NAME_PREFIX.exec(masked.slice(lineStart, match.index));
    if (!nameMatch) continue;

    // Jump straight to the `::=` OID assignment. Clauses before it (such as
    // `INDEX { ... }` or inline enum braces) cannot contain `::=` in masked text.
    const assignIdx = masked.indexOf('::=', match.index + match[0].length);
    if (assignIdx === -1) break;

    const openBrace = masked.indexOf('{', assignIdx + 3);
    if (openBrace === -1) break;

    let braceDepth = 1;
    let closeBrace = -1;
    for (let i = openBrace + 1; i < masked.length; i++) {
      const code = masked.charCodeAt(i);
      if (code === 123 /* { */) {
        braceDepth++;
      } else if (code === 125 /* } */) {
        braceDepth--;
        if (braceDepth === 0) {
          closeBrace = i;
          break;
        }
      }
    }
    if (closeBrace === -1) break;

    const end = closeBrace + 1;
    const parsed = parseObjectTypeRaw(
      detachString(nameMatch[1]),
      content.slice(lineStart, end),
      masked.slice(lineStart, end),
      intern,
      fileName
    );
    if (parsed) {
      out.push(parsed);
    }

    keywordRe.lastIndex = end;
  }
}

/**
 * The clauses that can follow SYNTAX in an OBJECT-TYPE or a TEXTUAL-CONVENTION.
 * Sticky, so it is tested at one position rather than searched for.
 */
// `\b` belongs to the words only: after `::=` comes whitespace, and there is no
// word boundary between `=` and a space - so with the boundary applied to the
// whole group, an assignment never ended the clause. A TEXTUAL-CONVENTION whose
// SYNTAX is its last clause then ran on into whatever followed the definition.
// `END` closes the module, so nothing can span it either.
const SYNTAX_TERMINATOR =
  /(?:(?:UNITS|MAX-ACCESS|ACCESS|STATUS|DESCRIPTION|REFERENCE|DISPLAY-HINT|INDEX|AUGMENTS|DEFVAL|END)\b|::=)/iy;

/**
 * Extract the SYNTAX clause of a definition.
 *
 * The clause ends at the next clause keyword, but only one that is not inside
 * the type itself: an enumeration is free to label a value `status(2)` or
 * `description(4)`, and a size constraint is written with parentheses and dots.
 * So the scan tracks brace, parenthesis and string depth, and only treats a
 * keyword at depth 0 as the end.
 *
 * @param content An OBJECT-TYPE block or a TEXTUAL-CONVENTION body
 * @returns The clause with its whitespace collapsed, or '' when there is none
 */
function extractSyntaxClause(content: string): string {
  const keyword = content.match(/\bSYNTAX\b/i);
  if (!keyword || keyword.index === undefined) return '';

  const start = keyword.index + keyword[0].length;
  let depth = 0;
  let inString = false;
  let end = content.length;

  for (let i = start; i < content.length; i++) {
    const code = content.charCodeAt(i);

    if (inString) {
      if (code === 34 /* " */) inString = false;
      continue;
    }

    if (code === 34 /* " */) {
      inString = true;
    } else if (code === 123 /* { */ || code === 40 /* ( */) {
      depth++;
    } else if (code === 125 /* } */ || code === 41 /* ) */) {
      if (depth > 0) depth--;
    } else if (depth === 0 && i > start) {
      // A clause keyword only ends the SYNTAX if it starts a word
      const previous = content.charCodeAt(i - 1);
      const isWordStart = previous === 32 || previous === 9 || previous === 10 || previous === 13;
      if (!isWordStart) continue;

      SYNTAX_TERMINATOR.lastIndex = i;
      if (SYNTAX_TERMINATOR.test(content)) {
        end = i;
        break;
      }
    }
  }

  return collapseWhitespace(content.slice(start, end));
}

/**
 * Split a SYNTAX clause into its base type and the values it constrains
 *
 * `INTEGER { up(1), down(2) }` gives the type `INTEGER` and two enumerated
 * values; `Integer32 (0..65535)` gives the type `Integer32` and a range.
 * @param syntaxRaw A SYNTAX clause as written in the MIB
 */
export function parseSyntaxValues(syntaxRaw: string): {
  syntax: string;
  enumValues?: Array<{ name: string; value: number }>;
  ranges?: Array<{ min: number; max: number }>;
} {
  let syntax = syntaxRaw.trim();
  let enumValues: Array<{ name: string; value: number }> | undefined;
  let ranges: Array<{ min: number; max: number }> | undefined;

  // Enumerated values: INTEGER { name(value), ... }, and BITS the same way
  const enumMatch = syntax.match(/(\w+(?:\s+\w+)*)\s*\{([^}]+)\}/);
  if (enumMatch) {
    const values: Array<{ name: string; value: number }> = [];
    const enumPattern = /([\w\-]+)\s*\(\s*(-?\d+)\s*\)/g;
    let enumItem;
    while ((enumItem = enumPattern.exec(enumMatch[2])) !== null) {
      values.push({ name: detachString(enumItem[1]), value: parseInt(enumItem[2], 10) });
    }
    if (values.length > 0) {
      syntax = detachString(enumMatch[1].trim());
      enumValues = values;
    }
  }

  // Size or range constraint: (SIZE (min..max)) or (min..max)
  const rangeMatch = syntax.match(/\(\s*(?:SIZE\s*\()?\s*(\d+)\s*\.\.\s*(\d+)\s*\)?\s*\)/i);
  if (rangeMatch) {
    ranges = [{ min: parseInt(rangeMatch[1], 10), max: parseInt(rangeMatch[2], 10) }];
    syntax = detachString(syntax.replace(/\s*\(.*\)\s*$/, '').trim());
  }

  return { syntax, enumValues, ranges };
}

/**
 * Extract TEXTUAL-CONVENTION definitions from MIB content
 */
function extractTextualConventions(
  content: string,
  masked: string,
  intern: StringInterner
): import('../types/mib').TextualConvention[] {
  const conventions: import('../types/mib').TextualConvention[] = [];

  // Most MIB modules define no TEXTUAL-CONVENTIONs; skip the scan entirely
  if (!containsKeyword(masked, HAS_TEXTUAL_CONVENTION)) return conventions;

  // Pattern: name ::= TEXTUAL-CONVENTION ... SYNTAX ...
  // The body runs to whatever definition comes next. The list is the set of
  // constructs a module can open with: without OBJECT IDENTIFIER in it,
  // SNMP-FRAMEWORK-MIB's last convention ran on through the four assignments
  // that follow it.
  // ...but a clause of the convention itself is not the next definition:
  // `SYNTAX OBJECT IDENTIFIER` is the line five of SNMPv2-TC's conventions end
  // on, and reading it as one cut the body before its own SYNTAX and dropped
  // the convention entirely. The clause names are only excluded when they are
  // used as clauses: OSPF-MIB has a convention actually called `Status`, and
  // the match is case-insensitive, so excluding the word outright swallowed it.
  const pattern =
    /([A-Za-z][\w-]*)\s*::=\s*TEXTUAL-CONVENTION([\s\S]*?)(?=\n[ \t]*(?!(?:SYNTAX|STATUS|DESCRIPTION|DISPLAY-HINT|REFERENCE|UNITS)\b(?![ \t]*::=))[A-Za-z][\w-]*[ \t\r\n]*(?:::=|OBJECT[ \t]+IDENTIFIER|OBJECT-TYPE|OBJECT-IDENTITY|MODULE-IDENTITY|NOTIFICATION-TYPE|OBJECT-GROUP|NOTIFICATION-GROUP|MODULE-COMPLIANCE|TRAP-TYPE|AGENT-CAPABILITIES|MACRO)|$)/gi;

  let match;
  while ((match = pattern.exec(masked)) !== null) {
    const name = detachString(match[1]);
    const bodyStart = match.index + match[0].length - match[2].length;
    const bodyEnd = match.index + match[0].length;
    // Two views of the same body: the real text holds the DESCRIPTION and the
    // DISPLAY-HINT, which live inside string literals, while the clause search
    // runs on the masked one - a description explaining what a SYNTAX clause
    // does would otherwise be read as the SYNTAX clause.
    const body = content.slice(bodyStart, bodyEnd);
    const maskedBody = masked.slice(bodyStart, bodyEnd);

    // Extract STATUS
    const statusMatch = maskedBody.match(/STATUS\s+([\w-]+)/i);
    const status = statusMatch ? intern(statusMatch[1].trim()) : undefined;

    // Extract DISPLAY-HINT
    const displayHintMatch = body.match(/DISPLAY-HINT\s+"([^"]+)"/i);
    const displayHint = displayHintMatch ? detachString(displayHintMatch[1]) : undefined;

    // Extract DESCRIPTION
    const descMatch = body.match(/DESCRIPTION\s+"([\s\S]*?)"/i);
    const description = descMatch ? collapseWhitespace(descMatch[1]) : undefined;

    // Extract SYNTAX with possible enum values or ranges. The clause itself is
    // never inside a string, so the masked copy carries it verbatim.
    const syntaxRaw = extractSyntaxClause(maskedBody);
    if (!syntaxRaw) continue;

    const { syntax, enumValues, ranges } = parseSyntaxValues(syntaxRaw);

    conventions.push({
      name,
      status,
      description,
      displayHint,
      syntax: intern(syntax),
      enumValues,
      ranges,
    });
  }

  return conventions;
}

/**
 * Escape regex metacharacters in a user-supplied search string
 */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Filter tree to the nodes a predicate accepts, plus their ancestors
 * @param tree MIB tree
 * @param matches Predicate deciding whether a node is kept on its own merit
 * @returns Filtered tree
 */
function filterTreeBy(tree: MibNode[], matches: (node: MibNode) => boolean): MibNode[] {
  // Single bottom-up pass with structural sharing: each node is visited once.
  // Leaf nodes and subtrees whose children all survive unchanged are reused
  // directly instead of allocating shallow clones, avoiding doubling tree
  // memory during broad searches (e.g. a single-character query).
  function filterNode(node: MibNode): MibNode | null {
    const children = node.children;
    if (children.length === 0) {
      return matches(node) ? node : null;
    }

    let filteredChildren: MibNode[] | null = null;
    let allSame = true;

    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      const filteredChild = filterNode(child);
      if (filteredChild) {
        if (!filteredChildren) filteredChildren = [];
        filteredChildren.push(filteredChild);
        if (filteredChild !== child) allSame = false;
      } else {
        allSame = false;
      }
    }

    if (!filteredChildren) {
      return matches(node) ? { ...node, children: EMPTY_CHILDREN } : null;
    }

    if (allSame) {
      return node;
    }

    return { ...node, children: filteredChildren };
  }

  const result: MibNode[] = [];
  for (let i = 0; i < tree.length; i++) {
    const filtered = filterNode(tree[i]);
    if (filtered) result.push(filtered);
  }

  return result;
}

/**
 * Filter tree to show only matching nodes and their ancestors
 * @param tree MIB tree
 * @param query Search query
 * @param descriptionMatches Description indexes matching the query, for nodes
 *   whose description is not held in memory (see lib/description-store)
 * @returns Filtered tree
 */
export function filterTreeByQuery(
  tree: MibNode[],
  query: string,
  descriptionMatches?: ReadonlySet<number>
): MibNode[] {
  if (!query) return tree;

  const lowerQuery = query.toLowerCase();

  // Descriptions are long, so they are matched with a case-insensitive regex
  // instead of lower-casing a copy of every description in the tree.
  const descriptionPattern = new RegExp(escapeRegExp(query), 'i');

  function matchesSelf(node: MibNode): boolean {
    return (
      node.name.toLowerCase().includes(lowerQuery) ||
      node.oid.includes(query) ||
      (node.descriptionIndex !== undefined
        // Held in IndexedDB: matched beforehand by findDescriptionMatches
        ? descriptionMatches?.has(node.descriptionIndex) === true
        : node.description !== '' && descriptionPattern.test(node.description))
    );
  }

  return filterTreeBy(tree, matchesSelf);
}

/**
 * Whether a node is an SNMP notification - a trap or an inform.
 * These are the NOTIFICATION-TYPE definitions of SMIv2 and the TRAP-TYPE
 * definitions of SMIv1.
 * @param node MIB node
 */
export function isNotificationNode(node: MibNode): boolean {
  const type = node.type.toUpperCase();
  return type === 'NOTIFICATION-TYPE' || type === 'TRAP-TYPE';
}

/**
 * Filter tree to show only notifications (traps/informs) and their ancestors
 * @param tree MIB tree
 * @returns Filtered tree
 */
export function filterTreeToNotifications(tree: MibNode[]): MibNode[] {
  return filterTreeBy(tree, isNotificationNode);
}

/**
 * Find a node by its OID.
 *
 * Descends one level per sub-identifier rather than scanning the whole tree.
 * An OID with no node of its own - an intermediate sub-identifier of a
 * multi-subid assignment - is skipped without leaving the level, the same way
 * the breadcrumb walks it.
 *
 * @param tree MIB tree
 * @param oid OID to look for
 * @param name Preferred name, when two modules landed on the same OID
 * @returns The node, or null if the tree has nothing at that OID
 */
export function findNodeByOid(tree: MibNode[], oid: string, name?: string): MibNode | null {
  const parts = oid.split('.').filter(Boolean);
  if (parts.length === 0) return null;

  let level = tree;

  for (let i = 0; i < parts.length; i++) {
    const prefix = parts.slice(0, i + 1).join('.');
    const isTarget = i === parts.length - 1;

    let chosen: MibNode | null = null;
    for (const node of level) {
      if (node.oid !== prefix) continue;
      // Prefer the node the caller asked for; otherwise the first at this OID
      if (isTarget && name !== undefined && node.name !== name) {
        chosen = chosen ?? node;
        continue;
      }
      chosen = node;
      break;
    }

    if (!chosen) continue; // No node at this sub-identifier - stay at this level
    if (isTarget) return chosen;
    level = chosen.children;
  }

  return null;
}

/**
 * Count all nodes in a tree
 * @param tree MIB tree
 * @param matches Optional predicate; only the nodes it accepts are counted
 * @returns Total node count
 */
export function countTreeNodes(tree: MibNode[], matches?: (node: MibNode) => boolean): number {
  let count = 0;

  const stack: MibNode[] = [...tree];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (!matches || matches(node)) count++;
    for (const child of node.children) {
      stack.push(child);
    }
  }

  return count;
}

/**
 * Flatten tree to array
 * @param tree MIB tree
 * @returns Flat array of nodes
 */
export function flattenTree(tree: MibNode[]): MibNode[] {
  const result: MibNode[] = [];

  function flatten(nodes: MibNode[]) {
    for (const node of nodes) {
      result.push(node);
      if (node.children.length > 0) {
        flatten(node.children);
      }
    }
  }

  flatten(tree);
  return result;
}

// === 3-pass approach functions ===

/**
 * Parse MIB file into ParsedModule format (for 3-pass tree building)
 * Does not resolve OIDs - returns raw parent names and SubIDs
 * @param content MIB file content
 * @param fileName Source file name (optional)
 * @returns ParsedModule
 */
export function parseMibModule(content: string, fileName?: string): import('../types/mib').ParsedModule {
  const intern = createStringInterner();
  const cleanedContent = removeComments(content);
  const mibName = intern(extractMibNameFromCleaned(cleanedContent) || 'UNKNOWN');

  // Extract IMPORTS before removing IMPORTS block
  const imports = extractImports(cleanedContent, intern);

  // Remove IMPORTS block to prevent parsing interference
  const cleanedWithoutImports = removeImportsClause(cleanedContent);

  // One masked copy for every definition scan: same text, same length, with
  // the macro definitions and the contents of string literals blanked out
  const masked = maskStringLiterals(blankMacroDefinitions(cleanedWithoutImports));

  const objects: import('../types/mib').RawMibObject[] = [];

  // Extract OID assignments (OBJECT IDENTIFIER, MODULE-IDENTITY, OBJECT-IDENTITY, etc.)
  const oidAssignments = extractOidAssignmentsRaw(cleanedWithoutImports, masked, intern);

  // Add OID assignments (OBJECT IDENTIFIER, MODULE-IDENTITY, OBJECT-IDENTITY, NOTIFICATION-TYPE)
  for (let i = 0; i < oidAssignments.length; i++) {
    const a = oidAssignments[i];
    objects.push({
      name: a.name,
      parentName: a.parent,
      subid: a.subids.length === 1 ? a.subids[0] : a.subids,
      type: a.type || 'OBJECT IDENTIFIER',
      description: a.description,
      status: a.status,
      variables: a.variables,
      fileName,
    });
  }

  // Extract and parse OBJECT-TYPE definitions directly into `objects`
  extractObjectTypes(cleanedWithoutImports, masked, objects, intern, fileName);

  // Add SMIv1 TRAP-TYPEs
  const traps = extractTrapTypes(cleanedWithoutImports, masked, intern);
  for (let i = 0; i < traps.length; i++) {
    traps[i].fileName = fileName;
    objects.push(traps[i]);
  }

  // Extract TEXTUAL-CONVENTIONs
  const textualConventions = extractTextualConventions(cleanedWithoutImports, masked, intern);

  return {
    moduleName: mibName,
    fileName: fileName || '',
    imports,
    objects,
    textualConventions: textualConventions.length > 0 ? textualConventions : undefined,
  };
}

const PARENT_NAMED_RE = /^([A-Za-z][\w-]*)\(\d+\)$/;
const SUBID_NAMED_RE = /^[\w-]+\((\d+)\)$/;
const PLAIN_DIGITS_RE = /^\d+$/;

function isWhitespaceCode(code: number): boolean {
  return (
    code === 32 ||
    (code >= 9 && code <= 13) ||
    code === 0x00a0 ||
    code === 0xfeff ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0x1680
  );
}

/**
 * Parse OID block content like "{ org ieee(111) lan-man-stds(802) 1 }"
 * Handles both simple format "{ parent subid }" and named number format "{ parent name(num) ... }"
 * @returns { parent: string, subids: number[] } or null if parsing fails
 */
function parseOidBlock(blockContent: string): { parent: string; subids: number[] } | null {
  // Trim using String.prototype.trim() so all \s whitespace (including NBSP
  // U+00A0 from copy-pasted vendor MIBs) is stripped consistently with /\s+/.
  const trimmed = blockContent.trim();
  if (trimmed.length === 0) return null;

  const start = trimmed.charCodeAt(0) === 123 /* { */ ? 1 : 0;
  const end = trimmed.charCodeAt(trimmed.length - 1) === 125 /* } */ ? trimmed.length - 1 : trimmed.length;
  const cleaned = trimmed.slice(start, end).trim();
  if (cleaned.length === 0) return null;

  // Split by whitespace (handling multiline)
  const parts = cleaned.split(/\s+/);
  if (parts.length < 2) return null;

  // The first element names the node the rest hangs off, and it may be written
  // in the named-number form the sub-identifiers use - IEEE modules anchor
  // themselves with `::= { iso(1) std(0) iso8802(8802) ... }`. Taking that
  // whole spelling as the name looks for a node called "iso(1)", which nothing
  // defines, and the module's entire subtree goes with it.
  const firstPart = parts[0];
  let parent = firstPart;
  if (firstPart.indexOf('(') !== -1) {
    const parentNamed = PARENT_NAMED_RE.exec(firstPart);
    if (parentNamed) parent = parentNamed[1];
  }

  const subids: number[] = [];

  // Process remaining parts
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    if (part.indexOf('(') !== -1) {
      // Check for named number format: name(number)
      const namedMatch = SUBID_NAMED_RE.exec(part);
      if (namedMatch) {
        subids.push(parseInt(namedMatch[1], 10));
      }
    } else if (PLAIN_DIGITS_RE.test(part)) {
      // Plain number
      subids.push(parseInt(part, 10));
    }
    // Skip non-matching parts (like identifiers without numbers)
  }

  if (subids.length === 0) return null;
  return { parent, subids };
}

function isIdentChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    (code >= 48 && code <= 57) || // 0-9
    code === 95 || // _
    code === 45 // -
  );
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * Walk backward from `keywordIndex` across whitespace to read the preceding
 * ASN.1 identifier. When `requireLineStart` is true, only spaces/tabs may
 * precede the identifier on its line (equivalent to `^[ \t]*([A-Za-z][\w-]*)\s+`).
 */
function readPrecedingIdentifier(
  text: string,
  keywordIndex: number,
  requireLineStart: boolean
): { name: string; start: number } | null {
  let end = keywordIndex;
  while (end > 0 && isWhitespaceCode(text.charCodeAt(end - 1))) {
    end--;
  }
  // At least one whitespace character must separate the name from the keyword
  if (end === keywordIndex || end === 0) return null;

  let start = end;
  while (start > 0 && isIdentChar(text.charCodeAt(start - 1))) {
    start--;
  }
  if (start === end || !isAsciiLetter(text.charCodeAt(start))) return null;

  if (requireLineStart) {
    let linePos = start;
    while (linePos > 0) {
      const code = text.charCodeAt(linePos - 1);
      if (code === 32 || code === 9) {
        linePos--;
      } else if (code === 10 || code === 13) {
        break;
      } else {
        return null;
      }
    }
    return { name: detachString(text.slice(start, end)), start: linePos };
  }

  return { name: detachString(text.slice(start, end)), start };
}

/**
 * Locate the first `::= { ... }` assignment starting at or after `fromIndex`
 * in `masked`, returning the `{ ... }` text and the end offset past `}`.
 */
function findNextOidAssignment(
  masked: string,
  fromIndex: number
): { oidBlock: string; end: number } | null {
  let pos = fromIndex;
  while (pos < masked.length) {
    const assignIdx = masked.indexOf('::=', pos);
    if (assignIdx === -1) return null;

    let bracePos = assignIdx + 3;
    while (bracePos < masked.length && isWhitespaceCode(masked.charCodeAt(bracePos))) {
      bracePos++;
    }

    if (bracePos < masked.length && masked.charCodeAt(bracePos) === 123 /* { */) {
      const closeBrace = masked.indexOf('}', bracePos + 1);
      if (closeBrace === -1) return null;
      return {
        oidBlock: masked.slice(bracePos, closeBrace + 1),
        end: closeBrace + 1,
      };
    }

    pos = assignIdx + 3;
  }
  return null;
}

const DESCRIPTION_RE = /DESCRIPTION\s+"([^"]*)"/i;
const STATUS_RE = /STATUS\s+([\w-]+)/i;
const OBJECTS_RE = /\bOBJECTS\s*\{([^}]*)\}/i;
const ACCESS_RE = /(?:ACCESS|MAX-ACCESS)\s+([\w-]+)/i;
const OID_ASSIGN_RE = /::=\s*(\{[^}]+\})/;

/**
 * Extract OID assignments in raw format (without resolution)
 * Returns parent name and SubIDs as-is
 */
function extractOidAssignmentsRaw(
  content: string,
  masked: string,
  intern: StringInterner
): Array<{ name: string; parent: string; subids: number[]; description?: string; type?: string; status?: string; variables?: string[] }> {
  const assignments: Array<{ name: string; parent: string; subids: number[]; description?: string; type?: string; status?: string; variables?: string[] }> = [];

  // Every scan below starts with a literal keyword on `masked` (so the regex
  // engine can skip directly via literal prefix search instead of testing
  // every identifier in the file), then reads the preceding identifier and
  // maps the matched range back to `content` by offset for DESCRIPTION text.

  // Pattern 1: identifier OBJECT IDENTIFIER ::= { ... }
  // Supports both simple and named number formats
  const pattern1 = /\bOBJECT\s+IDENTIFIER\s*::=\s*(\{[^}]+\})/gi;
  let match: RegExpExecArray | null;

  while ((match = pattern1.exec(masked)) !== null) {
    const ident = readPrecedingIdentifier(masked, match.index, false);
    if (!ident || ident.name === 'IMPORTS') continue;

    const parsed = parseOidBlock(match[1]);
    if (!parsed) continue;

    assignments.push({
      name: ident.name,
      parent: intern(parsed.parent),
      subids: parsed.subids,
      type: 'OBJECT IDENTIFIER',
    });
  }

  // Patterns 2-7: keyword-anchored block definitions (`<name> <KEYWORD> ... ::= { ... }`)
  const blockConstructs: Array<{
    keyword: RegExp;
    type: string;
    includeStatus: boolean;
    includeObjects: boolean;
  }> = [
    { keyword: /\bMODULE-IDENTITY\b/gi, type: 'MODULE-IDENTITY', includeStatus: false, includeObjects: false },
    { keyword: /\bOBJECT-IDENTITY\b/gi, type: 'OBJECT-IDENTITY', includeStatus: false, includeObjects: false },
    { keyword: /\bNOTIFICATION-TYPE\b/gi, type: 'NOTIFICATION-TYPE', includeStatus: true, includeObjects: true },
    { keyword: /\bMODULE-COMPLIANCE\b/gi, type: 'MODULE-COMPLIANCE', includeStatus: true, includeObjects: false },
    { keyword: /\bOBJECT-GROUP\b/gi, type: 'OBJECT-GROUP', includeStatus: true, includeObjects: false },
    { keyword: /\bNOTIFICATION-GROUP\b/gi, type: 'NOTIFICATION-GROUP', includeStatus: true, includeObjects: false },
  ];

  for (let c = 0; c < blockConstructs.length; c++) {
    const { keyword, type, includeStatus, includeObjects } = blockConstructs[c];

    while ((match = keyword.exec(masked)) !== null) {
      const ident = readPrecedingIdentifier(masked, match.index, true);
      if (!ident || ident.name === 'IMPORTS') continue;

      const found = findNextOidAssignment(masked, match.index + match[0].length);
      if (!found) break;

      keyword.lastIndex = found.end;

      const parsed = parseOidBlock(found.oidBlock);
      if (!parsed) continue;

      const fullMatch = content.slice(ident.start, found.end);
      const descMatch = DESCRIPTION_RE.exec(fullMatch);
      const description = descMatch ? collapseWhitespace(descMatch[1]) : '';
      const parent = intern(parsed.parent);

      if (includeStatus) {
        const maskedMatch = masked.slice(ident.start, found.end);
        const statusMatch = STATUS_RE.exec(maskedMatch);
        const status = statusMatch ? intern(statusMatch[1].trim()) : '';

        if (includeObjects) {
          // The OBJECTS clause lists the varbinds the notification carries
          const variables = parseNameList(OBJECTS_RE.exec(maskedMatch)?.[1]);
          assignments.push({
            name: ident.name,
            parent,
            subids: parsed.subids,
            description,
            type,
            status,
            variables,
          });
        } else {
          assignments.push({
            name: ident.name,
            parent,
            subids: parsed.subids,
            description,
            type,
            status,
          });
        }
      } else {
        assignments.push({
          name: ident.name,
          parent,
          subids: parsed.subids,
          description,
          type,
        });
      }
    }
  }

  return assignments;
}

/**
 * Split a brace list of identifiers - `{ ifIndex, ifAdminStatus }` - into names
 * @param inner The text between the braces, or undefined when there was no clause
 */
function parseNameList(inner: string | undefined): string[] | undefined {
  if (!inner) return undefined;

  const names = inner
    .split(',')
    .map(name => name.trim())
    .filter(name => /^[\w\-]+$/.test(name))
    .map(detachString);

  return names.length > 0 ? names : undefined;
}

/**
 * Find the specific-trap number a TRAP-TYPE block is assigned, skipping any
 * `::=` that appears inside a DESCRIPTION or other string literal
 * @returns The number and where the assignment starts, or null if the block
 *          has no bare numeric assignment
 */
function findTrapValue(
  block: string,
  trackStrings: boolean
): { value: number; index: number } | null {
  let inString = false;

  for (let i = 0; i < block.length; i++) {
    const code = block.charCodeAt(i);

    if (trackStrings) {
      if (inString) {
        if (code === 34 /* " */) inString = false;
        continue;
      }
      if (code === 34 /* " */) {
        inString = true;
        continue;
      }
    }

    if (code !== 58 /* : */) continue;
    if (block.charCodeAt(i + 1) !== 58 || block.charCodeAt(i + 2) !== 61 /* = */) continue;

    const value = block.slice(i + 3).match(/^\s*(\d+)/);
    return value ? { value: parseInt(value[1], 10), index: i } : null;
  }

  return null;
}

/**
 * Extract SMIv1 TRAP-TYPE definitions (RFC 1215).
 *
 * These predate NOTIFICATION-TYPE and are still how most enterprise MIBs
 * declare their traps:
 *
 *   linkDown TRAP-TYPE
 *       ENTERPRISE  acmeProducts
 *       VARIABLES   { ifIndex, ifOperStatus }
 *       DESCRIPTION "..."
 *       ::= 3
 *
 * The value is a bare specific-trap number rather than an OID, so the node is
 * placed the way RFC 3584 section 3.1 maps a trap onto an OID: under the
 * ENTERPRISE node, through a `0` sub-identifier - `acmeProducts.0.3`. (The one
 * exception in that mapping, ENTERPRISE `snmp` for the six generic traps of
 * RFC 1215, is not applied: those live at a fixed OID under `snmpTraps`, which
 * a module declaring its own traps never refers to.)
 */
function extractTrapTypes(
  content: string,
  masked: string,
  intern: StringInterner
): import('../types/mib').RawMibObject[] {
  const traps: import('../types/mib').RawMibObject[] = [];

  if (!containsKeyword(masked, HAS_TRAP_TYPE)) return traps;

  // Each definition runs from its own header line to the next one (or to the
  // end of the file), so a malformed block cannot swallow the trap after it.
  const header = /^[ \t]*([A-Za-z][\w-]*)[ \t]+TRAP-TYPE\b/gim;
  const starts: Array<{ name: string; index: number }> = [];

  let match;
  while ((match = header.exec(masked)) !== null) {
    starts.push({ name: detachString(match[1]), index: match.index });
  }

  // A DESCRIPTION explaining syntax can contain a `::=` of its own, so the
  // assignment is only looked for outside string literals - unless the quotes
  // in the file do not pair up, in which case tracking them would be worse
  // than ignoring them.
  const trackStrings = hasBalancedQuotes(content);

  for (let i = 0; i < starts.length; i++) {
    const { name, index } = starts[i];
    const end = i + 1 < starts.length ? starts[i + 1].index : content.length;
    const block = masked.slice(index, end);

    // ::= <specific-trap number>. A TRAP-TYPE has no braces around its value;
    // anything that does is some other construct and is left alone.
    const assignment = findTrapValue(block, trackStrings);
    if (!assignment) continue;

    // The clauses end at the assignment. The slice above runs to the next
    // TRAP-TYPE, so whatever definitions follow this one are in it too - and
    // their DESCRIPTION and STATUS are not this trap's.
    const clauses = block.slice(0, assignment.index);

    const enterpriseMatch = clauses.match(/\bENTERPRISE\s+([\w\-]+)/i);
    if (!enterpriseMatch) continue; // Nothing to hang the trap off

    // The clause text is masked, so the DESCRIPTION is read from the real one
    const descMatch = DESCRIPTION_RE.exec(content.slice(index, index + clauses.length));
    const statusMatch = clauses.match(/\bSTATUS\s+([\w\-]+)/i);

    traps.push({
      name,
      parentName: intern(enterpriseMatch[1]),
      subid: [0, assignment.value],
      type: 'TRAP-TYPE',
      description: descMatch ? collapseWhitespace(descMatch[1]) : '',
      // STATUS is not part of the RFC 1215 macro, but vendor MIBs add it
      status: statusMatch ? intern(statusMatch[1].trim()) : '',
      variables: parseNameList(clauses.match(/\bVARIABLES\s*\{([^}]*)\}/i)?.[1]),
    });
  }

  return traps;
}

/**
 * Parse OBJECT-TYPE definition in raw format (without OID resolution)
 * Returns parent name and SubID as-is
 */
function parseObjectTypeRaw(
  name: string,
  content: string,
  masked: string,
  intern: StringInterner,
  fileName?: string
): import('../types/mib').RawMibObject | null {
  // Every clause but the DESCRIPTION is read from `masked`, the same block with
  // the string literals blanked out. A description is free to quote an example
  // - IF-MIB explains `ifTestType` with `noTest OBJECT IDENTIFIER ::= { 0 0 }`
  // in the middle of a sentence - and that example sits before the real
  // assignment, so the object took the example's parent as its own.

  // Extract SYNTAX. Kept whole - an enumeration or a size constraint is part
  // of the type, and the details panel reads the values back out of it.
  const syntax = intern(extractSyntaxClause(masked));

  // Extract ACCESS or MAX-ACCESS
  const accessMatch = ACCESS_RE.exec(masked);
  const access = accessMatch ? intern(accessMatch[1].trim()) : '';

  // Extract STATUS
  const statusMatch = STATUS_RE.exec(masked);
  const status = statusMatch ? intern(statusMatch[1].trim()) : '';

  // Extract DESCRIPTION
  const descMatch = DESCRIPTION_RE.exec(content);
  const description = descMatch ? collapseWhitespace(descMatch[1]) : '';

  // Extract OID assignment (parent name and SubID only, no resolution).
  // Shared with every other construct, so an OBJECT-TYPE may be written
  // `::= { foo bar(1) }` or anchored at `iso(1)` like the rest of them.
  const oidMatch = OID_ASSIGN_RE.exec(masked);
  if (!oidMatch) return null;

  const parsed = parseOidBlock(oidMatch[1]);
  if (!parsed) return null;

  return {
    name,
    parentName: intern(parsed.parent),
    subid: parsed.subids.length === 1 ? parsed.subids[0] : parsed.subids,
    type: 'OBJECT-TYPE',
    syntax,
    access,
    status,
    description,
    fileName,
  };
}
