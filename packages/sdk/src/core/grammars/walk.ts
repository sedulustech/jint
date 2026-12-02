/**
 * Tree-sitter mapping of a source file into an element inventory: definitions, comments, and
 * imports. This module is the AST side of input: it parses, runs the grammar's compiled queries
 * (query.ts), and materializes the result - labels, comment attachment, the imports merge, the size
 * backstop. It holds no node-type names: the .scm assigns captures, the runtime sees only captures,
 * and every node no pattern captures passes through as nothing (unlisted nodes are legal and
 * silent).
 *
 * Extraction is flag-independent: which files are acquired is decided elsewhere; the parse and the
 * inventory are identical always. The inventory is pure data - no linting, no classifier calls.
 *
 * Graceful degradation: a file whose parse is flagged as partial still yields whatever the queries
 * matched (tree-sitter recovers per-node, so partial structure survives). hasError carries the
 * flag; the yielded elements are exact for what parsed.
 */

import {
  InternalError,
  SetupError,
  type DocstringOwner,
  type Element,
  type Span,
} from "../types.ts";
import { type Coverage } from "./coverage.ts";
import { extendQueries, isExtension } from "./extends.ts";
import {
  grammar,
  grammarExtensions,
  knownLanguages,
  languageOf,
  loadLanguage,
  parserFor,
  unclaimedExtension,
  EMBEDDED,
  type GrammarProvenance,
  type GrammarRegistry,
} from "./grammars.ts";
import {
  isEmptyComment,
  queryFor,
  resolveCandidates,
  runQuery,
  spanOf,
  type Candidate,
  type Capture,
  type MergeMode,
  type QueryNode,
  type Stretch,
  compileQuery,
  scmCaptureDeclarations,
  scmCaptureMerges,
  scmCaptureOmits,
  scmCommentlessCaptures,
  scmInjections,
  scmKeyOmits,
  scmNameOmits,
  scmValueOmits,
  scmCapturePolicy,
  scmEmittedNames,
  scmFirstNameCaptures,
  scmSelfNestingCaptures,
  scmSharesSpanCaptures,
  type SuppressionOptions,
  type SuppressionShape,
  scmSelfNesting,
} from "./query.ts";
import {
  SHARED_ELEMENT_CAPTURES,
  SHARED_PROJECTION,
  sharedDefinitionDefault,
  sharedPolicyDefault,
} from "./shared.ts";
import type { Node, Range } from "web-tree-sitter";

export { grammarExtensions, knownLanguages, languageOf, unclaimedExtension, EMBEDDED };
export type { GrammarRegistry } from "./grammars.ts";
export { isEmptyComment };
/** The element captures: a docstring projects into the comment kind (it IS a comment element). */
export type ElementCapture = Exclude<Capture, "docstring">;
export type { Capture };
export type { DocstringOwner } from "../types.ts";

/**
 * An inventory element. Slicing the source by its span yields its content, less what the grammar
 * omits from the capture's text.
 */
export interface InventoryElement {
  /** The element's identity: one uuidv4 minted when the walk creates it, carried unchanged after. */
  readonly id: string;
  /** Stable positional label: "d0", "d1", "c0", "i0". */
  readonly label: string;
  readonly span: Span;
  readonly content: string;
  /** The grammar-local tree-sitter node type of the captured node (identity, not vocabulary). */
  readonly nodeType: string;
  /**
   * The jint-owned capture the .scm assigned to this node: what the element IS. Rules and the
   * classifier route on it; the frozen vocabulary lives in query.ts. @docstring candidates carry
   * the comment capture (a docstring IS a comment element; docstringOf says whose).
   */
  readonly capture: ElementCapture;
  /** The grammar that extracted this element (the capture address resolves against it). */
  readonly grammar: string;
  /** The declared name, when a pattern bound @name (render-only; never an id). */
  readonly name?: string;
  /** The key, when a pattern binds @key: it has one in place of a name. */
  readonly key?: string;
  /** What the definition holds under its name or key, when a pattern binds @value. */
  readonly value?: string;
  /**
   * A definition's text up to its body (the node its pattern marks @body), else its first line: the
   * part that names it and says what it takes. Absent on comments and imports.
   */
  readonly signature?: string;
  /**
   * The comment run attached to this definition: leading comments ending strictly above its first
   * row, within the grammar's attach.gap (default: the directly preceding row). The run travels
   * OUTSIDE the span; comment-target rules judge the run through this field, so a definition whose
   * only comment is internal is still a comment subject via the count below.
   */
  readonly attachedComment?: readonly string[];
  /**
   * Docstring TEXTS this definition owns OUTSIDE its span: an owner=next docstring preceding it (a
   * leading `///`-style doc). The pair frame joins these into the measured documentation - without
   * them, a leading doc would count for the definition (docstringCount) yet never reach the
   * classifier. A BODY docstring (owner=enclosing, python's shape) sits inside the span and rides
   * content instead, so it never appears here - no text is measured twice.
   */
  readonly docstrings?: readonly string[];
  /** For a docstring element: what it documents; an orphan docstring never exists. */
  readonly docstringOf?: DocstringOwner;
  /** Non-empty comments fully inside this element's span (including nested elements' bodies). */
  readonly internalCommentCount: number;
  /**
   * Non-empty docstrings this definition owns (the pair split): ownership makes the definition a
   * comments match even with zero attached and zero internal comments, so a python function whose
   * only documentation is its docstring is still judged as documentation-with-code.
   */
  readonly docstringCount: number;
  /**
   * The enclosing element's label ("d3"), when this element sits inside one (a method inside its
   * class). Hierarchy travels with the element (design rules-context/02) - pairing reads it.
   */
  readonly parent?: string;
  /** The element's source exceeds the size backstop: never judged; named in-band. */
  readonly oversized?: boolean;
}

/** The structured element inventory for one file. */
export interface Inventory {
  /** True when tree-sitter flagged the parse (partial syntax); the yielded elements are still exact. */
  readonly hasError: boolean;
  /** Which grammar served this parse (embedded asset or user wasm by path+version). */
  readonly provenance: GrammarProvenance;
  readonly definitions: InventoryElement[];
  readonly comments: InventoryElement[];
  /** Exactly one merged element when the file has imports; empty otherwise. */
  readonly imports: InventoryElement[];
  readonly coverage: Coverage;
}

/**
 * The char -> token estimate behind the size backstop. The provider's limit is a TOKEN budget, not
 * a char budget; this side carries no tokenizer (and must not grow one - no new deps), so the
 * backstop converts source chars with the ~4-chars-per-token rule of thumb for code. An ESTIMATE,
 * not a measurement: dense symbol-heavy source reads as more tokens than the ratio predicts, which
 * is why the cap below keeps a margin under the measured ceiling instead of sitting on it.
 */
export function charsToTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

/**
 * The element size backstop, in TOKENS (the subject the provider's budget counts): any element
 * whose source exceeds this is emitted with oversized: true and skipped by the classifier -
 * ordinary code can never crash the run with an oversized judgment request. Chunking is rejected.
 *
 * Why 30k: measured against the live API (2026-10-05) on jev, the classifier before luna: it
 * accepted ~32k tokens and rejected ~48k with 400 max_tokens_exceeded - and that budget is SHARED
 * by the element source and the batched questions (instructions + criteria). The default 11-rule
 * batch costs ~2,080 estimated tokens (7,879 chars, measured), so a 30k element lands just under
 * the measured pass line: the 2k margin between this cap and the ~32k ceiling IS the criteria
 * reserve. It is deliberately NOT subtracted per run - adding rules beyond the default set eats it.
 * Two estimates stacked (chars/4 against a measured ceiling): a margin, not a guarantee.
 */
export const MAX_ELEMENT_TOKENS = 30_000;

// Flagging, not truncating: the classifier refuses oversized requests, and a skipped judgment is
// honest where a truncated element would be judged on half its source.
function applySizeBackstop<T extends { content: string }>(
  elements: readonly T[],
  enabled: boolean,
): T[] {
  if (!enabled) return [...elements];
  return elements.map((element) =>
    charsToTokens(element.content.length) > MAX_ELEMENT_TOKENS
      ? { ...element, oversized: true }
      : element,
  );
}

/**
 * Is a captured candidate an ELEMENT? The OWNING grammar's `capture.<name>.definition` directives
 * resolve it over the tier-1 shared defaults (the lingua franca's shape, the only capture-keyed
 * behavior the engine holds): a shared definition capture is an element unless its grammar
 * overrides to false; an AUTONOMOUS capture must declare true or it is inert (captured, never
 * materialized - the .scm said so, not an engine table).
 */
/**
 * One grammar's suppression facts: per-capture shapes (directive overrides over the tier-1 shared
 * defaults; an undeclared autonomous capture hides and absorbs nothing) and the nesting flags
 * (per-capture `capture.<name>.selfNesting`, or the file-wide bare `selfNesting` - the grammar-wide
 * form every capture of the grammar inherits).
 */
/**
 * The captures this grammar's walk yields candidates for: the shared lingua franca plus its
 * declared autonomous ELEMENT captures - the SAME set target validation admits (a definition-false
 * capture produces no elements, so neither side admits it).
 */
function resolveAddressable(scm: string): ReadonlySet<string> {
  const declared = scmCaptureDeclarations(scm);
  const addressable = new Set<string>(SHARED_ELEMENT_CAPTURES);
  for (const capture of declared.definitions) addressable.add(capture);
  return addressable;
}

function resolveSuppression(scm: string): SuppressionOptions {
  const declared = scmCapturePolicy(scm);
  const shapes = new Map<string, SuppressionShape>();
  for (const capture of scmEmittedNames(scm)) {
    shapes.set(capture, { ...sharedPolicyDefault(capture), ...declared.get(capture) });
  }
  const selfNestingCaptures = new Set<string>(scmSelfNestingCaptures(scm));
  if (scmSelfNesting(scm))
    for (const capture of scmEmittedNames(scm)) selfNestingCaptures.add(capture);
  return {
    shapes,
    selfNestingCaptures,
    sharesSpanCaptures: scmSharesSpanCaptures(scm),
    firstNameCaptures: scmFirstNameCaptures(scm),
  };
}

function resolveDefinitionCaptures(scm: string): ReadonlySet<string> {
  const declared = scmCaptureDeclarations(scm);
  const resolved = new Set<string>();
  for (const capture of scmEmittedNames(scm)) {
    if (declared.inert.has(capture)) continue;
    if (declared.definitions.has(capture) || sharedDefinitionDefault(capture))
      resolved.add(capture);
  }
  return resolved;
}

/**
 * Materialize candidates into the inventory: comment attachment (leading runs join the directly
 * following definition), internal-comment counting, the imports merge, labels, parent links.
 *
 * THE DIRECTIVE READS: grouping knobs a grammar sets in its .scm arrive here on the candidates
 * (Candidate.properties, the engine's own #set! parse). Every read carries its code default for the
 * absent case - a grammar with no directives gets the measured-default grouping (gap 1, enclosing
 * docstring owner, contiguous import runs), and the directive only declares a fact the pattern can
 * see about its own captures.
 */
function containsSpan(outer: Candidate, inner: Candidate): boolean {
  return (
    outer.node.startIndex <= inner.node.startIndex && outer.node.endIndex >= inner.node.endIndex
  );
}

/** A docstring candidate: the grammar's declared docstring convention (python's string-in-block). */
function isDocstring(c: Candidate): boolean {
  return c.capture === "docstring";
}

/**
 * Column-0 leak: some grammars' nodes (C includes) absorb the trailing newline and end at column 0
 * of the NEXT row - that row is not really claimed (nothing precedes col 0), so the effective end
 * row steps back one when the span closes at column 0.
 */
function effectiveEndRow(node: QueryNode): number {
  return node.endPosition.column === 0 && node.endPosition.row > node.startPosition.row
    ? node.endPosition.row - 1
    : node.endPosition.row;
}

/** The definitions that contain each queried candidate (itself too, when it is one), by start. */
type Enclosures = ReadonlyMap<Candidate, readonly Candidate[]>;

/**
 * One sweep answers every containment question: queries and definitions both walk in start order,
 * and a definition that ended before the cursor contains nothing later, so each query meets only
 * the definitions still open at its start.
 */
function enclosuresOf(
  definitions: readonly Candidate[],
  queries: readonly Candidate[],
): Enclosures {
  const byStart = (a: Candidate, b: Candidate) => a.node.startIndex - b.node.startIndex;
  const sweep = [...definitions].sort(byStart);
  const order = new Map(sweep.map((definition, at) => [definition, at]));
  // of two definitions with one span, the first encloses the second
  const encloses = (outer: Candidate, inner: Candidate): boolean =>
    containsSpan(outer, inner) &&
    !(containsSpan(inner, outer) && order.get(outer)! > (order.get(inner) ?? Infinity));
  const enclosures = new Map<Candidate, readonly Candidate[]>();
  const open: Candidate[] = [];
  let next = 0;
  for (const query of [...queries].sort(byStart)) {
    if (enclosures.has(query)) continue;
    const start = query.node.startIndex;
    while (next < sweep.length && sweep[next]!.node.startIndex <= start) open.push(sweep[next++]!);
    let live = 0;
    for (const definition of open) if (definition.node.endIndex >= start) open[live++] = definition;
    open.length = live;
    enclosures.set(
      query,
      open.filter((definition) => encloses(definition, query)),
    );
  }
  return enclosures;
}

/**
 * The candidates grouped by the innermost definition containing them (the file for top-level ones),
 * each group in document order. Comment attachment runs once per scope, so a method claims the doc
 * comment directly above it the way a top-level function does.
 */
function scopesOf(candidates: readonly Candidate[], enclosures: Enclosures): Candidate[][] {
  const scopes = new Map<Candidate | undefined, Candidate[]>();
  for (const candidate of candidates) {
    const scope = innermostContaining(enclosures, candidate);
    const members = scopes.get(scope);
    if (members === undefined) scopes.set(scope, [candidate]);
    else members.push(candidate);
  }
  return [...scopes.values()];
}

/** The innermost definition fully containing this candidate (never the candidate itself). */
function innermostContaining(enclosures: Enclosures, candidate: Candidate): Candidate | undefined {
  let innermost: Candidate | undefined;
  for (const definition of enclosures.get(candidate)!) {
    if (definition === candidate) continue;
    if (
      innermost === undefined ||
      definition.node.endIndex - definition.node.startIndex <=
        innermost.node.endIndex - innermost.node.startIndex
    ) {
      innermost = definition;
    }
  }
  return innermost;
}

/** The first definition starting at or after the position (definitions are ordered by start). */
function firstStartingAt(
  orderedDefinitions: readonly Candidate[],
  position: number,
): Candidate | undefined {
  let low = 0;
  let high = orderedDefinitions.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (orderedDefinitions[middle]!.node.startIndex >= position) high = middle;
    else low = middle + 1;
  }
  return orderedDefinitions[low];
}

/** Each attached comment's claiming definition; the first claimant wins, as a scan would. */
function claimantsOf(
  attachedRuns: ReadonlyMap<Candidate, readonly Candidate[]>,
): Map<Candidate, Candidate> {
  const claimants = new Map<Candidate, Candidate>();
  for (const [definition, run] of attachedRuns)
    for (const comment of run) if (!claimants.has(comment)) claimants.set(comment, definition);
  return claimants;
}

function ownerOf(
  candidate: Candidate,
  enclosures: Enclosures,
  orderedDefinitions: readonly Candidate[],
  claimants: ReadonlyMap<Candidate, Candidate>,
): DocstringOwner | undefined {
  if (candidate.properties?.["docstring.owner"] === "next") {
    const next = firstStartingAt(orderedDefinitions, candidate.node.endIndex);
    return next === undefined
      ? { kind: "module", name: "" }
      : {
          kind: next.capture as DocstringOwner["kind"],
          name: next.name ?? "",
        };
  }
  const claimant = claimants.get(candidate);
  if (claimant !== undefined) {
    return {
      kind: claimant.capture as DocstringOwner["kind"],
      name: claimant.name ?? "",
    };
  }
  // a file header the grammar declares: unless a definition directly below claimed it above
  if (candidate.properties?.["docstring.owner"] === "module") return { kind: "module", name: "" };
  const innermost = innermostContaining(enclosures, candidate);
  if (innermost === undefined)
    return isDocstring(candidate) ? { kind: "module", name: "" } : undefined;
  return {
    kind: innermost.capture as DocstringOwner["kind"],
    name: innermost.name ?? "",
  };
}

/**
 * Internal comments: every non-empty comment fully inside a definition counts for EACH containing
 * definition (a method body's comment counts for the method and its class) - the count is what lets
 * comment-target rules see a definition whose only comment is internal.
 */
function internalCommentCounts(
  enclosures: Enclosures,
  comments: readonly Candidate[],
): Map<Candidate, number> {
  const internalCounts = new Map<Candidate, number>();
  for (const comment of comments) {
    if (isDocstring(comment)) continue;
    if (isEmptyComment(comment.node.text)) continue;
    for (const definition of enclosures.get(comment)!) {
      internalCounts.set(definition, (internalCounts.get(definition) ?? 0) + 1);
    }
  }
  return internalCounts;
}

function claimCommentRuns(scope: readonly Candidate[]): Map<Candidate, readonly Candidate[]> {
  const attachedRuns = new Map<Candidate, readonly Candidate[]>();
  const pending: Candidate[] = [];
  let lastClaimantRow = -1;
  for (const candidate of scope) {
    const startRow = candidate.node.startPosition.row;
    if (candidate.capture === "comment") {
      if (startRow <= lastClaimantRow) {
        pending.length = 0;
        continue;
      }
      // a blank row between two comments ends the run: only the comments directly above attach
      const previous = pending.at(-1);
      if (previous !== undefined && startRow - effectiveEndRow(previous.node) > 1)
        pending.length = 0;
      pending.push(candidate);
      continue;
    }
    lastClaimantRow = effectiveEndRow(candidate.node);
    if (candidate.capture === "import") {
      pending.length = 0;
      continue;
    }
    const latest = pending.at(-1);
    const declared = candidate.properties?.["attach.gap"] ?? undefined;
    const allowed = declared === undefined ? 1 : Number.parseInt(declared, 10);
    const latestEnd = latest === undefined ? -1 : effectiveEndRow(latest.node);
    const gap = latest === undefined ? Infinity : startRow - latestEnd;
    if (latest !== undefined && gap <= allowed && latestEnd < startRow) {
      attachedRuns.set(candidate, [...pending]);
    }
    pending.length = 0;
  }
  return attachedRuns;
}

// Docstring ownership (the pair split): the count per definition that contains one, so the
// frame knows it carries documentation even when no comment attaches and none is internal.
// A "next" docstring counts for the definition AFTER it instead (its declared owner) - and its
// TEXT rides that definition's frame (docstrings): a leading doc sits outside every span, so
// the count alone would gate the comments target while the classifier never saw the words.
// An enclosing-owned docstring (python's body shape) counts only - its text is inside the
// definition's span already, and content carries it.
function docstringOwnership(
  candidates: readonly Candidate[],
  enclosures: Enclosures,
  orderedDefinitions: readonly Candidate[],
): { counts: Map<Candidate, number>; texts: Map<Candidate, readonly string[]> } {
  const counts = new Map<Candidate, number>();
  const texts = new Map<Candidate, readonly string[]>();
  for (const docstring of candidates) {
    if (!isDocstring(docstring) || isEmptyComment(docstring.node.text)) continue;
    if (docstring.properties?.["docstring.owner"] === "next") {
      const next = firstStartingAt(orderedDefinitions, docstring.node.endIndex);
      if (next !== undefined) {
        counts.set(next, (counts.get(next) ?? 0) + 1);
        const owned = [...(texts.get(next) ?? []), docstring.node.text];
        texts.set(next, owned);
      }
      continue;
    }
    for (const definition of enclosures.get(docstring)!) {
      counts.set(definition, (counts.get(definition) ?? 0) + 1);
    }
  }
  return { counts, texts };
}

/** The @docstring candidates, document order (empty texts are not docstrings). */
function docstringsOf(candidates: readonly Candidate[]): Candidate[] {
  return candidates
    .filter((c) => isDocstring(c) && !isEmptyComment(c.node.text))
    .sort((a, b) => a.node.startIndex - b.node.startIndex);
}

function parentLabelOf(
  candidate: Candidate,
  enclosures: Enclosures,
  labels: ReadonlyMap<Candidate, string>,
): string | undefined {
  const innermost = innermostContaining(enclosures, candidate);
  return innermost === undefined ? undefined : labels.get(innermost);
}

// The RUN MERGE, for any capture whose .scm declares `capture.<name>.merge`: same-capture nodes in
// a run become one element whose content is its span slice, so "slice the span, get the content"
// holds by construction. Another capture's candidate between two members always ends the run - a
// scattered member (a typescript re-export after code, a C #include mid-file) never drags
// intervening source into a merged span. `contiguous` also ends it at a blank row, at any other
// source between two members, and at a member that does not start its row (a trailing comment
// never joins the comment on the next row); `adjacent`
// lets blank rows and comments ride inside (a script's statements read as one element across them);
// `none` keeps every member its own element.
//
// a blank row between: the text between the two nodes carries two newlines (row-only gaps
// misread on grammars whose include nodes absorb neighboring newlines into their spans)
/**
 * The starts and the ends of the candidates of another capture (comments aside, when the mode lets
 * them ride inside a run), each sorted. Nodes nest, so a candidate stands between two members
 * exactly when it starts or ends in the gap; one that encloses both does neither, so two comments
 * inside one function still form a run.
 */
interface Interlopers {
  readonly starts: readonly number[];
  readonly ends: readonly number[];
}

function interlopersOf(
  candidates: readonly Candidate[],
  capture: string,
  mode: MergeMode,
): Interlopers {
  const others = candidates.filter(
    (o) => o.capture !== capture && !(mode === "adjacent" && o.capture === "comment"),
  );
  return {
    starts: others.map((o) => o.node.startIndex).sort((a, b) => a - b),
    ends: others.map((o) => o.node.endIndex).sort((a, b) => a - b),
  };
}

/** The count of sorted values below the bound (strictly below, or at most it when inclusive). */
function countBelow(sorted: readonly number[], bound: number, inclusive: boolean): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    const value = sorted[middle]!;
    if (value < bound || (inclusive && value === bound)) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Only whitespace precedes the node on its first row. */
function startsItsRow(candidate: Candidate, source: string): boolean {
  const rowStart = source.lastIndexOf("\n", candidate.node.startIndex - 1) + 1;
  return source.slice(rowStart, candidate.node.startIndex).trim() === "";
}

function runSplits(
  previous: Candidate | undefined,
  candidate: Candidate,
  interlopers: Interlopers,
  source: string,
  mode: MergeMode,
): boolean {
  if (previous === undefined || mode === "none") return true;
  if (mode === "contiguous") {
    const between = source.slice(previous.node.endIndex, candidate.node.startIndex);
    if ((between.match(/\n/g) ?? []).length > 1 || between.trim() !== "") return true;
    if (!startsItsRow(previous, source) || !startsItsRow(candidate, source)) return true;
  }
  const gapStart = previous.node.endIndex;
  const gapEnd = candidate.node.startIndex;
  const { starts, ends } = interlopers;
  // a start in [gapStart, gapEnd), or an end in (gapStart, gapEnd]
  const startsInGap = countBelow(starts, gapEnd, false) - countBelow(starts, gapStart, false);
  const endsInGap = countBelow(ends, gapEnd, true) - countBelow(ends, gapStart, true);
  return startsInGap > 0 || endsInGap > 0;
}

function mergeRuns(
  members: readonly Candidate[],
  candidates: readonly Candidate[],
  source: string,
  mode: MergeMode,
): Candidate[][] {
  const ordered = [...members].sort((a, b) => a.node.startIndex - b.node.startIndex);
  const interlopers = interlopersOf(candidates, ordered[0]?.capture ?? "", mode);
  const runs: Candidate[][] = [];
  for (const candidate of ordered) {
    if (runSplits(runs.at(-1)?.at(-1), candidate, interlopers, source, mode))
      runs.push([candidate]);
    else runs.at(-1)!.push(candidate);
  }
  return runs;
}

/**
 * A merged run as ONE candidate: its node runs from the first member's start to the last member's
 * end, so containment, comment ownership, span and content read the run like any captured node.
 */
function runCandidate(run: readonly Candidate[], source: string): Candidate {
  const first = run[0]!;
  const last = run.at(-1)!;
  if (run.length === 1) return first;
  return {
    ...first,
    node: {
      startIndex: first.node.startIndex,
      endIndex: last.node.endIndex,
      startPosition: first.node.startPosition,
      endPosition: last.node.endPosition,
      text: source.slice(first.node.startIndex, last.node.endIndex),
      type: first.node.type,
    },
  };
}

/**
 * The comment elements, sorted: with a declared comment merge, each run of comment nodes becomes
 * one element (docstrings never merge - they are string nodes, not comments). `first` is the run's
 * first node: containment and ownership were computed per node, so a run reads them through it.
 */
function mergedComments(
  texts: readonly Candidate[],
  candidates: readonly Candidate[],
  source: string,
  mode: MergeMode | undefined,
): { element: Candidate; first: Candidate }[] {
  const comments = texts.filter((c) => c.capture === "comment");
  const others = texts.filter((c) => c.capture !== "comment");
  const runs =
    mode === undefined || mode === "none"
      ? comments.map((c) => [c])
      : mergeRuns(comments, candidates, source, mode);
  return [
    ...runs.map((run) => ({ element: runCandidate(run, source), first: run[0]! })),
    ...others.map((c) => ({ element: c, first: c })),
  ].sort((a, b) => a.element.node.startIndex - b.element.node.startIndex);
}

/**
 * A definition's signature: its text up to the @body node its pattern marks, else its first line (a
 * binding, a prototype, a definition whose grammar marks no body).
 */
function signatureOf(definition: Candidate, source: string): string {
  const { startIndex, endIndex } = definition.node;
  const body = definition.bodyIndex;
  if (body !== undefined && body > startIndex && body <= endIndex) {
    return source.slice(startIndex, body).trimEnd();
  }
  return definition.node.text.split("\n", 1)[0]!.trimEnd();
}

function definitionCandidates(
  candidates: readonly Candidate[],
  source: string,
  definitionCaptures: ReadonlySet<string>,
  merges: ReadonlyMap<string, MergeMode>,
): Candidate[] {
  // the candidates come outermost first, also where two share a span
  const position = new Map(candidates.map((candidate, at) => [candidate, at]));
  const definitions: { readonly definition: Candidate; readonly at: number }[] = [];
  for (const capture of definitionCaptures) {
    const members = candidates.filter((c) => c.capture === capture);
    const mode = merges.get(capture);
    const runs =
      mode === undefined
        ? members.map((member) => [member])
        : mergeRuns(members, candidates, source, mode);
    for (const run of runs)
      definitions.push({ definition: runCandidate(run, source), at: position.get(run[0]!)! });
  }
  return definitions.sort((a, b) => a.at - b.at).map(({ definition }) => definition);
}

/** Which comments and docstrings belong to which definition, and how each definition encloses. */
interface CommentStructure {
  enclosures: Enclosures;
  /** The enclosures by the definitions that own comments, and those definitions. */
  owning: Enclosures;
  owners: readonly Candidate[];
  attachedRuns: Map<Candidate, readonly Candidate[]>;
  claimants: Map<Candidate, Candidate>;
  internalCounts: Map<Candidate, number>;
  docstringCounts: Map<Candidate, number>;
  docstringTexts: Map<Candidate, readonly string[]>;
}

function commentStructure(
  candidates: readonly Candidate[],
  definitions: readonly Candidate[],
  definitionCaptures: ReadonlySet<string>,
  commentless: ReadonlySet<string>,
): CommentStructure {
  const enclosures = enclosuresOf(definitions, [...candidates, ...definitions]);
  const owners = definitions.filter((d) => !commentless.has(d.capture));
  const owning =
    owners.length === definitions.length
      ? enclosures
      : enclosuresOf(owners, [...candidates, ...definitions]);
  const attachedRuns = new Map<Candidate, readonly Candidate[]>();
  const claimable = candidates.filter(
    (c) => c.capture === "comment" || c.capture === "import" || definitionCaptures.has(c.capture),
  );
  for (const scope of scopesOf(claimable, enclosures))
    for (const [definition, run] of claimCommentRuns(scope))
      if (!commentless.has(definition.capture)) attachedRuns.set(definition, run);
  const comments = candidates.filter((c) => c.capture === "comment");
  const { counts, texts } = docstringOwnership(candidates, owning, owners);
  return {
    enclosures,
    owning,
    owners,
    attachedRuns,
    claimants: claimantsOf(attachedRuns),
    internalCounts: internalCommentCounts(owning, comments),
    docstringCounts: counts,
    docstringTexts: texts,
  };
}

/**
 * Every non-empty comment and docstring is a comment element, whether standalone, attached to a
 * definition, internal to one, or a docstring. Attachment adds structure to a definition; it never
 * removes the comment element.
 */
function commentCandidates(
  candidates: readonly Candidate[],
  source: string,
  merges: ReadonlyMap<string, MergeMode>,
): { element: Candidate; first: Candidate }[] {
  const texts = [
    ...candidates.filter((c) => c.capture === "comment"),
    ...docstringsOf(candidates),
  ].filter((c) => !isEmptyComment(c.node.text));
  return mergedComments([...new Set(texts)], candidates, source, merges.get("comment"));
}

/**
 * What a grammar leaves out of its elements: nodes from a capture's text, a pattern from its names,
 * keys and values.
 */
interface Omissions {
  readonly texts: ReadonlyMap<string, OmittedStretches>;
  readonly names: ReadonlyMap<string, RegExp>;
  readonly keys: ReadonlyMap<string, RegExp>;
  readonly values: ReadonlyMap<string, RegExp>;
}

/** The stretches a capture's text leaves out, in source order, and where each starts. */
interface OmittedStretches {
  readonly stretches: readonly Stretch[];
  readonly starts: readonly number[];
}

function omissionsOf(scm: string, collected: ReadonlyMap<string, readonly Stretch[]>): Omissions {
  const texts = new Map<string, OmittedStretches>();
  for (const [capture, omitted] of scmCaptureOmits(scm)) {
    const stretches = [...(collected.get(omitted) ?? [])].sort((a, b) => a.start - b.start);
    texts.set(capture, { stretches, starts: stretches.map((s) => s.start) });
  }
  return {
    texts,
    names: scmNameOmits(scm),
    keys: scmKeyOmits(scm),
    values: scmValueOmits(scm),
  };
}

function contentOf(d: Candidate, omitted: OmittedStretches | undefined, source: string): string {
  if (omitted === undefined) return d.node.text;
  const { startIndex, endIndex } = d.node;
  let content = "";
  let at = startIndex;
  for (let i = countBelow(omitted.starts, startIndex, false); i < omitted.stretches.length; i++) {
    const { start, end } = omitted.stretches[i]!;
    if (start >= endIndex) break;
    content += source.slice(at, start);
    at = Math.min(end, endIndex);
  }
  return content + source.slice(at, endIndex);
}

const without = (text: string | undefined, omitted: RegExp | undefined): string | undefined =>
  (omitted === undefined ? text : text?.replace(omitted, "")) || undefined;

function definitionElement(
  d: Candidate,
  grammarId: string,
  source: string,
  omissions: Omissions,
  structure: CommentStructure,
  labels: ReadonlyMap<Candidate, string>,
): InventoryElement {
  return {
    id: crypto.randomUUID(),
    label: labels.get(d)!,
    span: spanOf(d.node),
    content: contentOf(d, omissions.texts.get(d.capture), source),
    nodeType: d.node.type,
    capture: d.capture as ElementCapture,
    grammar: grammarId,
    name: without(d.name, omissions.names.get(d.capture)),
    key: without(d.key, omissions.keys.get(d.capture)),
    value: without(d.value, omissions.values.get(d.capture)),
    signature: signatureOf(d, source),
    attachedComment: structure.attachedRuns.get(d)?.map((c) => c.node.text),
    docstrings: structure.docstringTexts.get(d),
    internalCommentCount: structure.internalCounts.get(d) ?? 0,
    docstringCount: structure.docstringCounts.get(d) ?? 0,
    parent: parentLabelOf(d, structure.enclosures, labels),
  };
}

function commentElement(
  { element, first }: { element: Candidate; first: Candidate },
  grammarId: string,
  structure: CommentStructure,
  labels: ReadonlyMap<Candidate, string>,
): InventoryElement {
  return {
    id: crypto.randomUUID(),
    label: labels.get(first)!,
    span: spanOf(element.node),
    content: element.node.text,
    nodeType: element.node.type,
    capture: "comment" as const,
    grammar: grammarId,
    internalCommentCount: 0,
    docstringCount: 0,
    parent: parentLabelOf(first, structure.enclosures, labels),
    docstringOf: ownerOf(first, structure.owning, structure.owners, structure.claimants),
  };
}

/** The import elements: imports merge `contiguous` unless the grammar declares another mode. */
function importElements(
  candidates: readonly Candidate[],
  grammarId: string,
  source: string,
  merges: ReadonlyMap<string, MergeMode>,
): InventoryElement[] {
  const imports = candidates.filter((c) => c.capture === "import");
  const runs = mergeRuns(imports, candidates, source, merges.get("import") ?? "contiguous");
  return runs.map((run, index) => {
    const merged = runCandidate(run, source);
    return {
      id: crypto.randomUUID(),
      label: "i" + String(index),
      span: spanOf(merged.node),
      content: merged.node.text,
      nodeType: merged.node.type,
      capture: "import" as const,
      grammar: grammarId,
      internalCommentCount: 0,
      docstringCount: 0,
    };
  });
}

function materialize(
  candidates: readonly Candidate[],
  grammarId: string,
  source: string,
  definitionCaptures: ReadonlySet<string>,
  merges: ReadonlyMap<string, MergeMode>,
  omissions: Omissions,
  commentless: ReadonlySet<string>,
): {
  definitions: InventoryElement[];
  comments: InventoryElement[];
  imports: InventoryElement[];
} {
  const definitions = definitionCandidates(candidates, source, definitionCaptures, merges);
  const structure = commentStructure(candidates, definitions, definitionCaptures, commentless);
  const comments = commentCandidates(candidates, source, merges);
  const labels = new Map<Candidate, string>();
  definitions.forEach((d, i) => labels.set(d, "d" + String(i)));
  comments.forEach(({ first }, i) => labels.set(first, "c" + String(i)));
  return {
    definitions: definitions.map((d) =>
      definitionElement(d, grammarId, source, omissions, structure, labels),
    ),
    comments: comments.map((c) => commentElement(c, grammarId, structure, labels)),
    imports: importElements(candidates, grammarId, source, merges),
  };
}

/** The types of a file's top nodes; a grammar that wraps the whole file in one node is looked into. */
function topNodeTypes(root: Node): string[] {
  const only = root.namedChildCount === 1 ? root.namedChild(0) : null;
  const inside = only !== null && only.namedChildCount > 0 ? only : root;
  return inside.namedChildren.flatMap((node) => (node === null ? [] : [node.type]));
}

interface DecomposeOptions {
  readonly queries?: string;
  readonly registry?: GrammarRegistry;
  /** False: the classifier sizes each call against the model's window instead (default true). */
  readonly backstop?: boolean;
}

/** The part of a file written in another language, and the languages around it. */
interface Injection {
  readonly range: Range;
  readonly around: readonly string[];
}

/** An injected element, in the file it is part of: its parent is the host when it has none inside. */
const hosted = (host: InventoryElement, element: InventoryElement): InventoryElement => ({
  ...element,
  label: `${host.label}.${element.label}`,
  parent: element.parent === undefined ? host.label : `${host.label}.${element.parent}`,
});

const inFileOrder = (
  own: readonly InventoryElement[],
  injected: readonly InventoryElement[],
): InventoryElement[] => [...own, ...injected].sort((a, b) => a.span.startByte - b.span.startByte);

type Elements = Pick<Inventory, "definitions" | "comments" | "imports">;

/** What the grammars of the injected languages capture in this file's definitions. */
async function injectedElements(
  source: string,
  language: string,
  definitions: readonly InventoryElement[],
  injections: ReadonlyMap<string, string>,
  options: DecomposeOptions,
  around: readonly string[],
): Promise<Elements> {
  const injected: Elements = { definitions: [], comments: [], imports: [] };
  for (const host of definitions) {
    const inner = injections.get(host.capture);
    if (inner === undefined) continue;
    const { start, end, startByte, endByte } = host.span;
    const inside = await decomposeRange(
      source,
      inner,
      { registry: options.registry, backstop: options.backstop },
      {
        range: {
          startIndex: startByte,
          endIndex: endByte,
          startPosition: { row: start.line - 1, column: start.column },
          endPosition: { row: end.line - 1, column: end.column },
        },
        around: [...around, language],
      },
    );
    injected.definitions.push(...inside.definitions.map((e) => hosted(host, e)));
    injected.comments.push(...inside.comments.map((e) => hosted(host, e)));
    injected.imports.push(...inside.imports.map((e) => hosted(host, e)));
  }
  return injected;
}

/** Every injected language has a grammar, and none is a language already open around it. */
function assertInjections(
  language: string,
  injections: ReadonlyMap<string, string>,
  registry: GrammarRegistry,
  around: readonly string[],
): void {
  for (const [capture, inner] of injections) {
    grammar(registry, inner);
    if (inner !== language && !around.includes(inner)) continue;
    throw new SetupError(
      "CONFIG_INVALID",
      `grammar ${language}: capture.${capture}.injection names "${inner}", which is already being parsed around it (${[...around, language].join(" > ")})`,
    );
  }
}

export const decompose = (
  source: string,
  language: string,
  options: DecomposeOptions = {},
): Promise<Inventory> => decomposeRange(source, language, options);

async function decomposeRange(
  source: string,
  language: string,
  options: DecomposeOptions,
  injection?: Injection,
): Promise<Inventory> {
  const registry = options.registry ?? EMBEDDED;
  const backstop = options.backstop ?? true;
  const entry = grammar(registry, language);
  const [parser, lang] = await Promise.all([parserFor(entry), loadLanguage(entry)]);
  const override =
    options.queries !== undefined && isExtension(options.queries)
      ? extendQueries(language, options.queries, entry.queries)
      : options.queries;
  const scm = override ?? entry.queries;
  const query = override
    ? await compileQuery(language, scm, lang)
    : await queryFor(entry, scm, lang);
  const injections = scmInjections(scm);
  const around = injection?.around ?? [];
  assertInjections(language, injections, registry, around);
  const tree = parser.parse(source, null, {
    includedRanges: injection === undefined ? undefined : [injection.range],
  });
  if (!tree) throw new InternalError(`parser returned no tree for ${language}`);

  // a tree lives in the parser's wasm memory, which one process shares and which holds at most
  // 2 GiB: every tree is freed once its elements are read, or a large run aborts the wasm instance
  try {
    const collected = new Map<string, Stretch[]>();
    for (const omitted of scmCaptureOmits(scm).values()) collected.set(omitted, []);
    const matched = new Set<string>();
    const candidates = resolveCandidates(
      runQuery(query, tree.rootNode, resolveAddressable(scm), collected, matched),
      resolveSuppression(scm),
    );
    const definitionCaptures = resolveDefinitionCaptures(scm);
    const { definitions, comments, imports } = materialize(
      candidates,
      language,
      source,
      definitionCaptures,
      scmCaptureMerges(scm),
      omissionsOf(scm, collected),
      scmCommentlessCaptures(scm),
    );
    const injected = await injectedElements(
      source,
      language,
      definitions,
      injections,
      options,
      around,
    );
    const captured = definitions.length + comments.length + imports.length > 0;
    return {
      coverage: {
        language,
        matched: [...matched],
        uncaptured: captured ? undefined : topNodeTypes(tree.rootNode),
      },
      hasError: tree.rootNode.hasError,
      provenance: entry.provenance,
      definitions: applySizeBackstop(inFileOrder(definitions, injected.definitions), backstop),
      comments: applySizeBackstop(inFileOrder(comments, injected.comments), backstop),
      imports: applySizeBackstop(inFileOrder(imports, injected.imports), backstop),
    };
  } finally {
    tree.delete();
  }
}

/** What every reported element shares; the report never carries the walked source. */
interface ProjectionBase {
  readonly span: Span;
  readonly label: string;
  readonly parent?: string;
}

export const nameOrKey = ({
  name,
  key,
}: Pick<InventoryElement, "name" | "key">): string | undefined => name ?? key;

/** The report's element. The parent is its label, whatever form the caller's element holds it in. */
export function projectElement(
  element: Omit<InventoryElement, "parent" | "content" | "nodeType">,
  parent: string | undefined,
): Element {
  const base: ProjectionBase = { span: element.span, label: element.label, parent };
  const project = SHARED_PROJECTION[element.capture];
  if (project !== undefined) return project(element, base);
  const name = nameOrKey(element);
  if (name === undefined) return { kind: element.capture, ...base };
  return { kind: element.capture, ...base, name };
}

export function fileElement(id: string, content: string): Element {
  const lines = content.split("\n").length;
  return {
    kind: "file",
    span: {
      start: { line: 1, column: 0 },
      end: { line: lines, column: 0 },
      startByte: 0,
      endByte: content.length,
    },
    label: id,
  };
}
