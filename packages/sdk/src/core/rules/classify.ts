/**
 * The seam between rules and the judge: rules compile to questions, questions batch into one
 * classifier call per state, answers stream back as readings, failures stream on the same channel
 * as typed errors. Deciding severity is the handle callback's job, never this seam's.
 */

import { CAPTURE_ADDRESS } from "@jint/contract/schema";
import { newClassificationId } from "../classify-id.ts";
import {
  charsToTokens,
  fileElement,
  MAX_ELEMENT_TOKENS,
  projectElement,
  type GrammarRegistry,
  type Inventory,
  type InventoryElement,
} from "../grammars/walk.ts";
import { estimateTokens } from "../provider/pacer.ts";
import { judgesWholeUnit, ruleInScope } from "../scope.ts";
import {
  ClassifyError,
  InternalError,
  type AnyState,
  type ElementState,
  type FileState,
  type ClassifiedAnswer,
  type DocstringOwner,
  type Refusal,
  type Element,
  type Classifier,
  type Classification,
  type QuestionSchema,
  type Rule,
  type Span,
  type Unit,
  type UnitKind,
  type RuleTarget,
} from "../types.ts";
import { composeAll, composeRule, type Composition } from "./spec.ts";
import type { Handle } from "./handle.ts";

/** Which rule and block (block span label or unit id) a question id belongs to. */
export interface QuestionAttribution {
  readonly rule: string;
  readonly blockId: string | null;
}

/**
 * A compiled question batch: the classifier-facing questions plus the questionId -> attribution
 * map. Question ids never reach the model — this map is the only attribution channel.
 */
export interface QuestionBatch {
  readonly questions: Record<string, QuestionSchema>;
  readonly attribution: Map<string, QuestionAttribution>;
  /** Question id -> the handle compiled from that question's composition. */
  readonly handles: Map<string, Handle>;
}

export function questionId(ruleName: string, blockId: string): string {
  return `${ruleName} in ${blockId}`;
}

function questionSpec(rule: Rule, composition: Composition): QuestionSchema {
  const { schema } = composition;
  const instructions = schema.instructions;
  if (rule.kind === "score") {
    return {
      type: "score",
      instructions,
      criteria: schema.criteria as [string, string, ...string[]],
    };
  }
  if (rule.kind === "choice") {
    return { type: "choice", instructions, criteria: schema.criteria as Record<string, string> };
  }
  return {
    type: "noul",
    instructions,
    criteria: schema.criteria as { true: string; false: string },
  };
}

/**
 * Compile rules to questions for ONE unit state, criteria-as-rule: the rule's criteria and
 * instructions pass straight through (no engine-added prefix - the state's path and extension say
 * what the unit is, and rule authors self-describe). Question ids (record keys) are never sent —
 * the attribution map correlates answers.
 */
export function compileRuleQuestions(
  rules: readonly Rule[],
  unitId: string,
  element: Element = fileElement(unitId, ""),
  text = "",
  compositions?: ReadonlyMap<string, Composition>,
): QuestionBatch {
  const questions: Record<string, QuestionSchema> = {};
  const attribution = new Map<string, QuestionAttribution>();
  const handles = new Map<string, Handle>();
  for (const rule of rules) {
    const id = questionId(rule.name, unitId);
    const composition = compositions?.get(rule.name) ?? composeRule(rule, element, text, unitId);
    questions[id] = questionSpec(rule, composition);
    handles.set(id, composition.handle);
    attribution.set(id, { rule: rule.name, blockId: unitId });
  }
  return { questions, attribution, handles };
}

/**
 * Compile an element's rules to questions. One element per call means bare rule names key the
 * answers with no id-space collisions.
 */
export function compileElementQuestions(
  rules: readonly Rule[],
  element: Element,
  text: string,
  compositions?: ReadonlyMap<string, Composition>,
): Record<string, QuestionSchema> {
  const questions: Record<string, QuestionSchema> = {};
  for (const rule of rules) {
    const composition =
      compositions?.get(rule.name) ??
      composeRule(rule, element, text, `L${element.span.start.line}`);
    questions[rule.name] = questionSpec(rule, composition);
  }
  return questions;
}

/**
 * The span label for a judged span of a file: the LOC interval, 1-based — "L19" for a single line,
 * "L19-L28" for a range. Top-level spans are disjoint, so ids are unique within a file and point
 * straight at the source. Unit ids only — element identity is a classify-time uuidv4, never a
 * positional span.
 */
export function spanLabel(span: {
  readonly start: { readonly line: number };
  readonly end: { readonly line: number };
}): string {
  return span.start.line === span.end.line
    ? `L${span.start.line}`
    : `L${span.start.line}-L${span.end.line}`;
}

/**
 * The state a unit is classified under: the one place its shape and key order are written. The
 * model reads the same state differently under another key order, so every state a classifier is
 * asked about - a run's, the one-shot classify's, the run UI's try-it - is built here. A file's id
 * is its line interval; an element brings its own. `includePath` is set only for a caller that
 * decides it, and never travels.
 */
export function classifiedState(
  of: { readonly path: string; readonly content: string },
  includePath?: boolean,
  parts?: Readonly<Record<string, unknown>>,
): FileState;
export function classifiedState(
  of: { readonly path: string; readonly source: string; readonly id: string },
  includePath?: boolean,
  parts?: Readonly<Record<string, unknown>>,
): ElementState;
export function classifiedState(
  of: { readonly path: string } & (
    | { readonly content: string }
    | { readonly source: string; readonly id: string }
  ),
  includePath?: boolean,
  parts?: Readonly<Record<string, unknown>>,
): FileState | ElementState {
  const flag = includePath === undefined ? {} : { includePath };
  // the parts spread FIRST: the fixed keys are the state's identity, and a caller cannot rewrite it
  const named = parts === undefined ? {} : parts;
  if ("content" in of) {
    const lines = of.content.split("\n").length;
    return {
      ...named,
      path: of.path,
      content: of.content,
      id: spanLabel({ start: { line: 1 }, end: { line: lines } }),
      ...flag,
    };
  }
  return { ...named, path: of.path, source: of.source, id: of.id, ...flag };
}

export function invalidAnswerError(
  input: string,
  ruleName: string,
  unusableAnswer?: ClassifiedAnswer,
): ClassifyError {
  return new ClassifyError(
    "PROVIDER_RESPONSE_INVALID",
    input,
    `answer for '${ruleName}' is missing or not a finite number`,
    unusableAnswer === undefined ? { rule: ruleName } : { cause: unusableAnswer, rule: ruleName },
  );
}

type AskedAnswer = ClassifiedAnswer | Refusal | undefined;

export function isRefusal(answer: unknown): answer is Refusal {
  return typeof answer === "object" && answer !== null && (answer as Refusal).refused === true;
}

/**
 * The outcome of one asked question: a refusal is a refused classification, a finite value a valued
 * one, anything else (missing, malformed) a response-invalid error.
 */
function outcomeFor(
  rule: string,
  input: string,
  answer: AskedAnswer,
): Classification | ClassifyError {
  if (isRefusal(answer))
    return { id: newClassificationId(), rule, input, refused: true, cached: answer.cached };
  if (answer === undefined || typeof answer.value !== "number" || !Number.isFinite(answer.value))
    return invalidAnswerError(input, rule, answer as ClassifiedAnswer | undefined);
  return classificationFields(rule, input, answer);
}

function classificationFields(
  rule: string,
  input: string,
  answer: ClassifiedAnswer,
): Classification {
  return {
    id: newClassificationId(),
    rule,
    input,
    value: answer.value,
    probabilities: answer.probabilities,
    confidence: answer.confidence,
    choice: answer.choice,
    cached: answer.cached,
  };
}

/** The finding a classification becomes, or nothing: one handle read, no second resolution. */

export async function* classifyUnit(
  unit: Unit,
  rules: readonly Rule[],
  classifier: Classifier,
): AsyncGenerator<Classification | ClassifyError> {
  if (rules.length === 0) return;
  // Any acquisition resolves into target instances upstream, so every rule participates.
  const unitId = unit.state.id;
  const element = fileElement(unitId, unit.state.content);
  const compositions = composeAll(rules, element, unit.state.content, unit.state.path);
  const reply = await askByPath(
    unit.state,
    rules,
    (group) =>
      compileRuleQuestions(group, unitId, element, unit.state.content, compositions).questions,
    classifier,
    unit.state.path,
  );
  if (reply.error !== null) {
    yield reply.error;
    return;
  }
  const answers = reply.answers;
  for (const rule of rules) {
    yield outcomeFor(rule.name, unit.state.path, answers[questionId(rule.name, unitId)]);
  }
}

/**
 * Map anything a classifier threw into a streamed typed error; the seam's code survives. The
 * original rides along as cause: renderers print only the message, but debugging keeps the full
 * thrown value.
 */
export function toClassifyError(input: string, thrown: unknown): ClassifyError {
  if (thrown instanceof ClassifyError) {
    // The seam throws with the state path; the pipeline refines block-scoped inputs.
    return new ClassifyError(thrown.code, input, thrown.message, { cause: thrown });
  }
  if (thrown instanceof Error)
    return new ClassifyError("INTERNAL", input, thrown.message, { cause: thrown });
  // Non-Error throwables carry their detail only as cause; the message is the full string.
  return new ClassifyError("INTERNAL", input, String(thrown), { cause: thrown });
}

// ---------------------------------------------------------------------------

export interface ClassifyEvent {
  readonly event: Classification | ClassifyError;
  /** The measured subject; whole-unit readings measure the file itself. */
  readonly element?: Element;
  /**
   * The handle compiled from the same composition that built this question. In memory only: the
   * record stores the finding, never the policy that produced it.
   */
  readonly handle?: Handle;
}

/** A skipped oversized element, named for the report: identity and size, never the content. */
export interface OversizedElement {
  /** The stable positional walk label ("d5"). */
  readonly label: string;
  readonly capture: string;
  readonly span: Span;
  /** Source size in UTF-16 code units (content.length), as the note reports it. */
  readonly chars: number;
  /**
   * Set when the call, not the element alone, did not fit the model's input window: the window
   * (maxInputTokens). Absent = skipped by the fixed backstop.
   */
  readonly limit?: number;
}

export interface ClassifyResult {
  readonly events: ClassifyEvent[];
  /** A PROVIDER_AUTH error aborts the whole run. */
  readonly fatal: boolean;
  /** The derived inventory, when the source parsed into elements; absent on derivation failure. */
  readonly inventory?: Inventory;
  /** Elements skipped as oversized: never judged; every skip named in-band, not counted. */
  readonly oversized: readonly OversizedElement[];
  readonly notes: string[];
}

/**
 * The run-wide in-flight-call ceiling. Quota and pacing are the caller's run-wide wrapper's job; a
 * second cap here could never bind.
 */
export const DEFAULT_CONCURRENCY = 16;

/**
 * THE target grammar - the routes from a rule's target to elements. One implementation serves BOTH
 * selection tiers, so a target's element mapping can never drift between them. Oversized elements
 * are never judged - the size backstop trades their readings for the run's reliability; every skip
 * is named in-band.
 *
 * The comment targets are a PAIR split (round-8 naming): `comments` is the documentation unit - a
 * definition judged together with the comments it owns (the pair frame: attached run + inline
 * comments + docstrings + code). Owned comment elements never match separately - that would judge
 * the same text twice; a module-level docstring has no definition frame, so its element speaks for
 * it. `loose-comments` is the complement: comments no definition owns (standalone runs and inline
 * comments outside any definition). The two are disjoint and jointly exhaustive over comment text,
 * so a rule measures every comment under exactly one target and narration fires once per frame.
 */
export interface TargetableElement {
  readonly capture: string;
  /** The grammar that extracted the element; a qualified capture address resolves against it. */
  readonly grammar?: string;
  readonly oversized?: boolean;
  readonly attachedComment?: readonly string[];
  /** Owned docstring texts sitting OUTSIDE the span (owner=next); a body docstring rides content. */
  readonly docstrings?: readonly string[];
  /** Non-empty comments inside the body slice; they stay in place, never duplicated into the run. */
  readonly internalCommentCount?: number;
  /** Docstrings this definition owns (the pair split): documentation the frame carries. */
  readonly docstringCount?: number;
  /**
   * Set on a comment element with an owner: a definition-owned comment is spoken for by its
   * definition's pair frame (never judged as a separate comments match); a module docstring has no
   * frame, so the element itself addresses comments-target rules.
   */
  readonly docstringOf?: DocstringOwner;
}

export function matchesTarget(target: string, element: TargetableElement): boolean {
  if (element.oversized === true) return false;
  const isCommentElement = element.capture === "comment";
  const ownsComments =
    (element.attachedComment?.length ?? 0) > 0 ||
    (element.internalCommentCount ?? 0) > 0 ||
    (element.docstringCount ?? 0) > 0;
  switch (target) {
    case "comments":
      return ownsComments;
    case "loose-comments":
      return (
        isCommentElement &&
        (element.docstringOf === undefined || element.docstringOf.kind === "module")
      );
    case "functions":
      return element.capture === "function";
    case "classes":
      return element.capture === "class";
    case "methods":
      return element.capture === "method";
    case "types":
      return element.capture === "type";
    case "bindings":
      return element.capture === "binding";
    case "definitions":
      return (
        element.capture === "function" ||
        element.capture === "method" ||
        element.capture === "class" ||
        element.capture === "type" ||
        element.capture === "binding"
      );
    case "imports":
      return element.capture === "import";
    case "files":
      return false;
    default: {
      const qualified = target.match(CAPTURE_ADDRESS);
      if (qualified === null) {
        throw new InternalError("unvalidated rule target reached the evaluator: " + target);
      }
      return element.grammar === qualified[1] && element.capture === qualified[2];
    }
  }
}

/** Per-rule scoping: a scoped-out rule/element pair costs zero classifier calls. */
/** One rule's targets, list or shorthand, as a list. */
export const targetsOf = (rule: {
  readonly target: RuleTarget | readonly RuleTarget[];
}): readonly RuleTarget[] => {
  const target = rule.target;
  // not Array.isArray: TS7 does not narrow readonly-array unions through it
  if (typeof target === "string") return [target];
  return target;
};

export const rulesForElement = (
  rules: readonly Rule[],
  element: InventoryElement,
  path?: string,
  configAdmits = true,
): Rule[] =>
  rules.filter(
    (rule) =>
      targetsOf(rule).some((target) => matchesTarget(target, element)) &&
      (path === undefined ||
        (ruleInScope(rule, path) && (rule.include !== undefined || configAdmits))),
  );

export interface ClassifyFileOptions {
  /** Explicit grammar override; when absent the language comes from the state path's extension. */
  readonly language?: string;
  /** The run's registry value; absent = the embedded base. */
  readonly registry?: GrammarRegistry;
  /**
   * Whether the CONFIG scope admitted this unit's path (walk-union). False for files only a RULE
   * include claimed: unscoped rules then do not measure them - the rule that named the file owns
   * it. Absent = true (the bypass inputs: file operand, str, paths list - and the one-shot scope
   * below, which has no walk at all).
   */
  readonly configAdmits?: boolean;
  /**
   * The model's input window in tokens. Set: each call is sized against it with its own rules'
   * questions, and the fixed element backstop does not apply. Unset: the fixed backstop.
   */
  readonly maxInputTokens?: number;
  /** Characters of request JSON per token for that sizing; unset = the default of 4. */
  readonly charsPerToken?: number;
  /** The caller's named parts: they join each element's state beside its own source. */
  readonly parts?: Readonly<Record<string, unknown>>;
}

/** ClassifyFileOptions under construction: a caller sets only the options it has. */
export type ClassifyFileOptionsDraft = {
  -readonly [K in keyof ClassifyFileOptions]: ClassifyFileOptions[K];
};

export { walkUnit, type WalkedUnit } from "./walk-unit.ts";
import { walkUnit, type WalkedUnit } from "./walk-unit.ts";

/**
 * The measured pair frame of one element: owned documentation, then code, joined by single
 * newlines. Exported because it IS the seam's frame contract - the tests that pin what the
 * classifier sees (docstring texts, run-line joining) compose frames through it, not through a copy
 * that could drift.
 */
export function elementContent(element: InventoryElement): string {
  // A docstring out of context always reads like narration; naming what it documents restores the
  // reading "as written".
  const docstringLead = element.docstringOf
    ? [
        `docstring of ${element.docstringOf.kind}${element.docstringOf.name ? ` ${element.docstringOf.name}` : ""}:`,
      ]
    : [];
  // The measured documentation, in document order: owned docstring texts (an owner=next
  // docstring sits BEFORE the definition, outside its span - it flows here), then the attached
  // run. Each text loses its trailing newline before joining: comment spans reach the next
  // line's start, so raw texts joined with "\n" would put a blank line between run lines.
  const documentation = [...(element.docstrings ?? []), ...(element.attachedComment ?? [])].map(
    (text) => text.replace(/\n+$/, ""),
  );
  return [...docstringLead, ...documentation, element.content].join("\n");
}

interface ClassifierReply {
  readonly answers: Record<string, ClassifiedAnswer | Refusal>;
  readonly error: ClassifyError | null;
}

/** One classifier call; failures convert to a streamed ClassifyError (the seam's code survives). */
async function askClassifier(
  state: AnyState,
  questions: Record<string, QuestionSchema>,
  classifier: Classifier,
  input: string,
): Promise<ClassifierReply> {
  try {
    return { answers: await classifier(state, questions), error: null };
  } catch (thrown) {
    return { answers: {}, error: toClassifyError(input, thrown) };
  }
}

/**
 * One classifier call per includePath group: the path reaches only the rules that ask for it, so
 * every other rule reads the same code the same way wherever the file sits. A unit whose rules all
 * agree makes the one call it always did.
 */
async function askByPath(
  state: AnyState,
  rules: readonly Rule[],
  compile: (group: readonly Rule[]) => Record<string, QuestionSchema>,
  classifier: Classifier,
  input: string,
): Promise<ClassifierReply> {
  const answers: Record<string, ClassifiedAnswer | Refusal> = {};
  for (const withPath of [false, true]) {
    const group = rules.filter((rule) => (rule.includePath === true) === withPath);
    if (group.length === 0) continue;
    const reply = await askClassifier(
      { ...state, includePath: withPath },
      compile(group),
      classifier,
      input,
    );
    if (reply.error !== null) return reply;
    Object.assign(answers, reply.answers);
  }
  return { answers, error: null };
}

function emitWholeUnitClassifications(
  events: ClassifyEvent[],
  element: Element,
  unitReply: ClassifierReply,
  questionIds: readonly string[],
  input: string,
  compositions: ReadonlyMap<string, Composition>,
): void {
  if (unitReply.error !== null) {
    events.push({ event: unitReply.error });
    return;
  }
  for (const id of questionIds) {
    const rule = id.slice(0, id.indexOf(" in "));
    events.push({
      event: outcomeFor(rule, input, unitReply.answers[id]),
      element,
      handle: compositions.get(rule)?.handle,
    });
  }
}

/**
 * Whole-unit rules: files-target rules are relational claims judged over the whole unit. A
 * piped-string unit is its own inventory — the whole input is the element, so EVERY rule judges it
 * whole; a target routes elements of a parsed inventory, and a piped-string unit has none by
 * design. No grammar is ever inferred for it.
 */
function wholeUnitRules(
  rules: readonly Rule[],
  path: string,
  kind: UnitKind,
  configAdmits: boolean,
  walked: boolean,
): Rule[] {
  return rules.filter(
    (rule) =>
      ruleInScope(rule, path) &&
      (rule.include !== undefined || configAdmits) &&
      judgesWholeUnit(rule, kind, walked),
  );
}

/**
 * Per-rule scoping: scoped-out pairs cost zero calls, but they are SIGNAL. One aggregated note per
 * unit (per-unit-per-rule notes would inherit the rules x files fan-out and drown the stream) lists
 * each scoped rule and what it skipped. The path is constant within a unit, so every scoped rule is
 * either in scope for the whole unit or out for all of it.
 */
function scopeNotesFor(
  rules: readonly Rule[],
  inventory: readonly InventoryElement[],
  path: string,
  kind: UnitKind,
  configAdmits: boolean,
): string[] {
  const noteParts: string[] = [];
  for (const rule of rules) {
    if (rule.include === undefined && rule.exclude === undefined) continue;
    if (ruleInScope(rule, path) && (rule.include !== undefined || configAdmits)) continue;
    if (judgesWholeUnit(rule, kind)) {
      noteParts.push(`rule '${rule.name}' scope excluded the whole unit`);
      continue;
    }
    const targets = Array.isArray(rule.target) ? rule.target : [rule.target];
    const scopedOut = inventory.filter((element) =>
      targets.some((target) => matchesTarget(target, element)),
    ).length;
    if (scopedOut > 0) noteParts.push(`rule '${rule.name}' scope excluded ${scopedOut} element(s)`);
  }
  // A file only a RULE scope admitted: every unscoped rule (no include of its own - it
  // follows the config include) is out too - ONE aggregate line, not one per rule.
  if (!configAdmits) {
    const unscopedRules = rules.filter((rule) => rule.include === undefined).length;
    if (unscopedRules > 0)
      noteParts.push(
        `${unscopedRules} unscoped rule(s) follow the config scope and skip this file (the unscoped option measures it anyway)`,
      );
  }
  if (noteParts.length === 0) return [];
  return [`${path}: scope excluded - ${noteParts.join("; ")}`];
}

const spanLines = (e: { readonly span: Span }): number => e.span.end.line - e.span.start.line;

/**
 * The definition a comment line belongs to when the comment sits ABOVE it (outside its span): the
 * nearest following element whose attached run carries the comment's text.
 */
function ownerOfComment(
  inventory: readonly InventoryElement[],
  comment: InventoryElement,
): InventoryElement | undefined {
  const text = comment.content.trim();
  return inventory
    .filter(
      (e) =>
        e.capture !== "comment" &&
        e.span.start.line > comment.span.end.line &&
        (e.attachedComment ?? []).join("\n").includes(text),
    )
    .sort((x, y) => x.span.start.line - y.span.start.line)[0];
}

/**
 * The element a line selector names: always ONE WHOLE element, never a fragment. Candidates are the
 * elements containing the line (start.line <= L <= end.line) plus, for a comment line, the
 * definition the comment sits above; a comment element itself is never the pick when a definition
 * is - the unit of the comments target is the definition with its comments. The inventory nests
 * (methods in classes), so the pick is the INNERMOST (smallest span) candidate.
 *
 * With `rules` (the run's scoped rules), only candidates some rule measures count, and an oversized
 * element is not measurable: a method inside an over-size class is still reachable. When no
 * candidate is measurable the outermost containing element is returned, so the caller's skip note
 * explains the miss - never silence. Undefined = nothing contains the line: the caller reports
 * in-band. (Element ids are run-scoped internals, never a selector - the only public query is the
 * line.)
 */
/**
 * The element whose span contains the line, the innermost first: the @L resolution, shared by a
 * rule's element selection and by a query that names one place.
 */
export function innermostContaining<T extends { readonly span: Span }>(
  items: readonly T[],
  line: number,
): T | undefined {
  const containing = items.filter(
    (item) => item.span.start.line <= line && line <= item.span.end.line,
  );
  return [...containing].sort((a, b) => spanLines(a) - spanLines(b))[0];
}

export function selectElement(
  inventory: readonly InventoryElement[],
  selector: { readonly line: number },
  rules?: { readonly rules: readonly Rule[]; readonly path?: string },
): InventoryElement | undefined {
  const containing = inventory.filter(
    (e) => e.span.start.line <= selector.line && selector.line <= e.span.end.line,
  );
  if (containing.length === 0) return undefined;
  const candidates = containing.filter((e) => e.capture !== "comment");
  for (const comment of containing.filter((e) => e.capture === "comment")) {
    const owner = ownerOfComment(inventory, comment);
    if (owner !== undefined && !candidates.includes(owner)) candidates.push(owner);
  }
  const innermost = (list: readonly InventoryElement[]): InventoryElement | undefined =>
    innermostContaining(list, selector.line) ?? list[0];
  if (rules === undefined) return innermost(candidates) ?? innermost(containing);
  const measurable = candidates.filter(
    (e) => e.oversized !== true && rulesForElement(rules.rules, e, rules.path).length > 0,
  );
  return innermost(measurable) ?? containing[0];
}

/**
 * The elements a RANGE selector names: exactly the elements FULLY ENCLOSED in the inclusive span
 * [start, end] - deliberately dumb, no containing-expansion. A range partially overlapping an
 * element selects nothing from it (the two-partials-excluded case is the pinned regression); an
 * element enclosed exactly is selected. Order-preserving; empty = the caller reports the miss
 * in-band, never silence. (Element ids are run-scoped internals, never a selector.)
 */
export function selectElements(
  inventory: readonly InventoryElement[],
  range: { readonly start: number; readonly end: number },
): InventoryElement[] {
  return inventory.filter((e) => e.span.start.line >= range.start && e.span.end.line <= range.end);
}

interface ElementJob {
  /** The walked element's id, carried from the request through findings to the UI; never positional. */
  readonly id: string;
  readonly element: Element;
  readonly source: string;
  readonly rules: Rule[];
}

/**
 * One job per element with at least one scoped rule. Positional span ids shift on edits above and
 * collide across files; a run-scoped uuidv4 needs neither stability nor readability.
 */
function elementJobsFor(
  rules: readonly Rule[],
  inventory: readonly InventoryElement[],
  path: string,
  configAdmits: boolean,
  maxInputTokens?: number,
  charsPerToken?: number,
): { jobs: ElementJob[]; skipped: OversizedElement[] } {
  const jobs: ElementJob[] = [];
  const skipped: OversizedElement[] = [];
  for (const element of inventory) {
    const scoped = rulesForElement(rules, element, path, configAdmits);
    if (scoped.length === 0) continue;
    const job: ElementJob = {
      id: element.id,
      element: projectElement(element, element.parent),
      source: elementContent(element),
      rules: scoped,
    };
    const limit = maxInputTokens;
    if (limit !== undefined && callTokens(job, path, charsPerToken) > limit) {
      skipped.push({
        label: element.label,
        capture: element.capture,
        span: element.span,
        chars: element.content.length,
        limit,
      });
      continue;
    }
    jobs.push(job);
  }
  return { jobs, skipped };
}

/**
 * The estimated tokens of an element's largest call: its source plus the questions of the rules
 * that apply to it. The path group that asks for the path sends a few more tokens, so both groups
 * are sized and the larger one counts.
 */
function callTokens(job: ElementJob, statePath: string, charsPerToken?: number): number {
  let largest = 0;
  for (const withPath of [false, true]) {
    const group = job.rules.filter((rule) => (rule.includePath === true) === withPath);
    if (group.length === 0) continue;
    const state = classifiedState({ path: statePath, source: job.source, id: job.id }, withPath);
    largest = Math.max(
      largest,
      estimateTokens(state, compileElementQuestions(group, job.element, job.source), charsPerToken),
    );
  }
  return largest;
}

/**
 * One element, one call, all of the element's rules batched inside. Returns true when an auth
 * failure ended the run.
 */
async function classifyElementJob(
  job: ElementJob,
  statePath: string,
  classifier: Classifier,
  events: ClassifyEvent[],
  parts?: Readonly<Record<string, unknown>>,
): Promise<boolean> {
  const input = `${statePath}#${job.id}`;
  const compositions = composeAll(job.rules, job.element, job.source, statePath);
  const questions = compileElementQuestions(job.rules, job.element, job.source, compositions);
  const elementReply = await askByPath(
    classifiedState({ path: statePath, source: job.source, id: job.id }, undefined, parts),
    job.rules,
    (group) => compileElementQuestions(group, job.element, job.source, compositions),
    classifier,
    input,
  );
  if (elementReply.error !== null) {
    events.push({ event: elementReply.error });
    return elementReply.error.code === "PROVIDER_AUTH";
  }
  // Every question asked gets a classification or an error: a refusal is a refused classification, an
  // answer the model never gave is reported, not dropped.
  for (const rule of Object.keys(questions)) {
    events.push({
      event: outcomeFor(rule, input, elementReply.answers[rule]),
      element: job.element,
      handle: compositions.get(rule)?.handle,
    });
  }
  return false;
}

/**
 * Elements fan out as concurrent one-element calls; the in-flight ceiling and pace are the CALLER's
 * run-wide knobs. Work completes out of order; the report is sorted downstream for stable output.
 * Returns true when an auth failure aborted the remaining queue.
 */
async function runElementJobs(
  pendingJobs: readonly ElementJob[],
  statePath: string,
  classifier: Classifier,
  isAborted: () => boolean,
  events: ClassifyEvent[],
  parts?: Readonly<Record<string, unknown>>,
): Promise<boolean> {
  let nextJobIndex = 0;
  let authAborted = false;
  const drainQueue = async (): Promise<void> => {
    while (nextJobIndex < pendingJobs.length && !authAborted && !isAborted()) {
      const job = pendingJobs[nextJobIndex++]!;
      if (await classifyElementJob(job, statePath, classifier, events, parts)) authAborted = true;
    }
  };
  await Promise.all(Array.from({ length: pendingJobs.length }, drainQueue));
  return authAborted;
}

/**
 * Unit-scoped rules are relational claims that judge the unit, never its elements. Returns true
 * when an auth failure ended the run.
 */
async function classifyWholeUnit(
  unit: Unit,
  rules: readonly Rule[],
  classifier: Classifier,
  events: ClassifyEvent[],
  configAdmits: boolean,
  hasInventory: boolean,
): Promise<ClassifyError | null> {
  const state = unit.state;
  const wholeRules = wholeUnitRules(rules, state.path, unit.kind, configAdmits, hasInventory);
  if (wholeRules.length === 0) return null;
  const fileId = state.id;
  const element = fileElement(fileId, state.content);
  const compositions = composeAll(wholeRules, element, state.content, state.path);
  const unitReply = await askByPath(
    state,
    wholeRules,
    (group) => compileRuleQuestions(group, fileId, element, state.content, compositions).questions,
    classifier,
    state.path,
  );
  emitWholeUnitClassifications(
    events,
    element,
    unitReply,
    wholeRules.map((rule) => questionId(rule.name, fileId)),
    state.path,
    compositions,
  );
  const failure = events.find(
    (streamed) =>
      streamed.event instanceof ClassifyError && streamed.event.code === "PROVIDER_AUTH",
  );
  return failure?.event instanceof ClassifyError ? failure.event : null;
}

/**
 * A walk failure streams as an error — but ONLY when a rule on the unit needed the inventory.
 * Unit-scoped (files-target) rules judge the unit itself; an empty inventory is their healthy
 * state, not a failure (the css file tier and element-free shims measure fine without one).
 */
function collectWalkFailure(
  unit: Unit,
  walked: WalkedUnit,
  events: ClassifyEvent[],
  needed: boolean,
): void {
  if (!needed || walked.failed === null) return;
  // missing grammar on a FILE is sweep coverage, never an error: unsupported extensions
  // aggregate into the coverage note; explicit file selection fails earlier at the input
  // boundary, with the supported list. On a str unit it stays an error: declare --language.
  if (unit.kind === "file" && walked.failed.startsWith("no grammar mapping")) return;
  const state = unit.state;
  events.push({
    event: new ClassifyError(
      "WALK_FAILED",
      state.path,
      `cannot map to elements: ${walked.failed}`,
      // The cause rides the Error for debugging; renderers print only the message, bounded.
      walked.failedCause !== undefined ? { cause: walked.failedCause } : undefined,
    ),
  });
}

/**
 * The inventory's oversized elements, projected to identity + size: the skips are IN the inventory
 * already (flagged), so the report channel carries them verbatim instead of a count that loses who
 * was skipped.
 */
function oversizedElements(inventory: Inventory | undefined): OversizedElement[] {
  if (inventory === undefined) return [];
  return [...inventory.definitions, ...inventory.comments, ...inventory.imports]
    .filter((e) => e.oversized === true)
    .map((e) => ({ label: e.label, capture: e.capture, span: e.span, chars: e.content.length }));
}

export async function classifyFile(
  unit: Unit,
  rules: readonly Rule[],
  classifier: Classifier,
  isAborted: () => boolean = () => false,
  options: ClassifyFileOptions = {},
  walked?: WalkedUnit,
): Promise<ClassifyResult> {
  const state = unit.state;
  const events: ClassifyEvent[] = [];
  const configAdmits = options.configAdmits ?? true;

  const maxInputTokens = options.maxInputTokens;
  const hasInventory = walked !== undefined || unit.kind === "file";
  const wholeRules = wholeUnitRules(rules, state.path, unit.kind, configAdmits, hasInventory);
  const fileLimit = maxInputTokens ?? MAX_ELEMENT_TOKENS;
  const fileOversized =
    "content" in state &&
    (maxInputTokens === undefined
      ? charsToTokens(state.content.length) > fileLimit
      : wholeRules.length > 0 &&
        estimateTokens(
          state,
          compileRuleQuestions(
            wholeRules,
            state.id,
            fileElement(state.id, state.content),
            state.content,
          ).questions,
          options.charsPerToken,
        ) > fileLimit);
  const fileOversizedNote =
    fileOversized && wholeRules.length > 0
      ? [
          `file too large for file-scope rules - ${state.content.length} chars over the ${fileLimit}-token ${maxInputTokens === undefined ? "backstop" : "input window"}`,
        ]
      : [];
  if (
    !fileOversized &&
    (await classifyWholeUnit(unit, rules, classifier, events, configAdmits, hasInventory)) !== null
  )
    return { events, fatal: true, oversized: [], notes: [] };

  const walkedUnit = walked ?? (await walkUnit(unit, options));
  const needsInventory = rules.some(
    (rule) =>
      ruleInScope(rule, state.path) &&
      (rule.include !== undefined || configAdmits) &&
      !judgesWholeUnit(rule, unit.kind, hasInventory),
  );
  collectWalkFailure(unit, walkedUnit, events, needsInventory);

  const notes = [
    ...scopeNotesFor(rules, walkedUnit.inventory, state.path, unit.kind, configAdmits),
    ...fileOversizedNote,
  ];
  const flagged = oversizedElements(walkedUnit.derived);
  if (isAborted()) return { events, fatal: false, oversized: flagged, notes };
  const { jobs: elementJobs, skipped } = elementJobsFor(
    rules,
    walkedUnit.inventory,
    state.path,
    configAdmits,
    maxInputTokens,
    options.charsPerToken,
  );
  const oversized = [...flagged, ...skipped];
  if (elementJobs.length === 0) return { events, fatal: false, oversized, notes };

  const authAborted = await runElementJobs(
    elementJobs,
    state.path,
    classifier,
    isAborted,
    events,
    options.parts,
  );
  return { events, fatal: authAborted, inventory: walkedUnit.derived, oversized, notes };
}
