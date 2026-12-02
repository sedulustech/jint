/**
 * Lint — the one function most consumers need. State-in/findings-out: resolves the input, derives
 * each file's element inventory, classifies every element x every inventory-scoped rule in one
 * chunked pass, subject-scoped rules over the whole subject — runs each rule's handle, streams
 * Classifications, Findings and per-subject ClassifyErrors (signalled, but never run-failing).
 *
 * Files fan out in waves of at most FILE_CONCURRENCY in-flight classifier pipelines (design §7.4
 * cost control); events stream per file as its wave completes, classifications before findings.
 *
 * The pipeline never resolves paths it wasn't given, never knows about the terminal, and never
 * throws for per-subject failures (design §1, §7).
 */

import { CoverageTally } from "./grammars/coverage.ts";
import { loadCustomGrammars } from "./grammars/grammars.ts";
import { assertCaptureAddress } from "./grammars/query.ts";
import {
  grammarExtensions,
  languageOf,
  MAX_ELEMENT_TOKENS,
  unclaimedExtension,
  type GrammarRegistry,
  type InventoryElement,
} from "./grammars/walk.ts";
import { walkInputOptions } from "./input-options.ts";
import { denylistMatch, SECRET_DENYLIST, type OwnedScope } from "./input/dir.ts";
import { inferKind, resolveInput } from "./input/infer.ts";
import { parsePathsList } from "./input/paths.ts";
import {
  inputStats,
  renderInputSummary,
  type InputStats,
  type InputSummary,
} from "./input/stats.ts";
import { selectedOf, type SelectedElement } from "./output/echo.ts";
import { createClassifier } from "./provider/client.ts";
import { assertEndpointKey, resolveEndpoint } from "./provider/endpoint.ts";
import {
  checkRunKnobs,
  DEFAULT_CONCURRENCY,
  DEFAULT_TIMEOUT,
  withLimit,
  withTimeout,
  TOKENS_PER_MINUTE,
  withTokenRate,
} from "./provider/pacer.ts";
import { absentRelations, type Relations } from "./relations/relations.ts";
import { ruleDigest } from "./rule-digest.ts";
import {
  classifyFile,
  type ClassifyFileOptionsDraft,
  classifiedState,
  rulesForElement,
  targetsOf,
  matchesTarget,
  selectElement,
  selectElements,
  type ClassifyEvent,
  type OversizedElement,
  type WalkedSubject,
} from "./rules/classify.ts";
import {
  resolveAllCustomTargets,
  runCustomRules,
  type ResolvedCustomTargets,
} from "./rules/custom/execute.ts";
import { targetNamesOf, type CustomRule } from "./rules/custom/schema.ts";
import { judgesWholeSubject, ruleScopeClaims, ruleInScope, type ScopeKeys } from "./scope.ts";
import {
  ClassifyError,
  SetupError,
  type InputKind,
  type Classifier,
  type Element,
  type LintEvent,
  type Classification,
  type Finding,
  type Rule,
  type Subject,
} from "./types.ts";
import { POOL_FAILED_NOTE, walkAll } from "./walk-pool.ts";
import type { ResolvedConfig } from "../config/load.ts";
import type { RunSink } from "./provider/debug.ts";
import type { ComposeState, FileSubject } from "./rules/custom/schema.ts";
import type { RuleDigest } from "@jint/contract";

/** Max files with an in-flight classifier pipeline at once (fan-out bound, design §7.4). */
const FILE_CONCURRENCY = 4;

export interface LintOptions {
  config: ResolvedConfig;
  /** Input override (CLI flags); a string[] means explicit file paths. */
  input?: string | string[];
  inputType?: InputKind;
  /** Extra input exclusions, unioned with config.exclude. */
  exclude?: readonly string[];
  /**
   * Measure named files and a path list as given: the config's rules scope (rules.include/exclude)
   * is not applied to them. A rule's own include/exclude still is - it records where the rule's
   * claim holds. Directory walks ignore it.
   */
  unscoped?: boolean;
  /** Sensors removed by name (CLI --disable). */
  disable?: readonly string[];
  /** If set, ONLY these rules run (CLI --rule, repeatable). Applied after disable. */
  only?: readonly string[];
  /** Swappable classifier; defaults to the configured provider's adapter. */
  classifier?: Classifier;
  /**
   * The transport log sink (vendor backoff/warn/error visibility), called with one UNPREFIXED line
   * per event: the tool prefix is the client's voice, never the SDK's. Only reaches the default
   * classifier (an explicit classifier carries its own logging).
   */
  log?: (line: string) => void;
  /**
   * Whether the default classifier serves answers from the answer cache (CLI --no-cache; default
   * true). Only reaches the default classifier.
   */
  cache?: boolean;
  /**
   * The run record the default classifier's exchanges go into (see setupRun). Absent or null: no
   * run directory is written. Only reaches the default classifier (an explicit classifier carries
   * its own recording).
   */
  sink?: RunSink | null;
  /**
   * The relations session a custom rule reads its subject's surroundings from. Absent: lint owns
   * one rooted at the working directory and closes it. The session starts no server until a rule
   * asks for a relation.
   */
  relations?: Relations;
  /**
   * One in-memory str subject (the CLI's piped-stdin form): judged whole under `path` (default
   * "str:stdin"); bypasses input resolution entirely. Its own inventory — every rule judges the
   * whole input, no grammar is ever inferred, and it never WALK_FAILEDs.
   */
  str?: { readonly content: string; readonly path?: string };
  /**
   * Extra keys the classifier reads beside the subject's text: a record, or a function called once
   * with the str's `{ path, text }`. They join every state classified under the run - the
   * subject's, and each element's - and they may not name one of the state's own keys. A str input
   * only.
   */
  stateParts?: Readonly<Record<string, unknown>> | ComposeState<FileSubject>;
  /**
   * Walk workers (threads) for the parse phase. Unset: JINT_WALK_WORKERS, else a pool sized to the
   * machine once the run has at least 64 files to walk, in-process below that. 1 walks in-process;
   * larger values force a pool of that many threads.
   */
  walkWorkers?: number;
  /** Explicit grammar for the str subject (CLI --language); no effect on resolved inputs. */
  language?: string;
  /**
   * In-flight classifier-call ceiling, run-wide (CLI --concurrency; config key of the same name;
   * default 16, max 64). Overrides the config when set.
   */
  concurrency?: number;
  /**
   * Per-call timeout in seconds (CLI --timeout; config key of the same name; default 30). A hung
   * call becomes a per-element PROVIDER_TIMEOUT failure instead of pinning a run-wide slot.
   */
  timeout?: number;
  /**
   * Config-scope basis for dir inputs: the dir-walk root's path relative to the config's directory.
   * Dir-walked paths and scope patterns (config exclude + per-rule include/exclude) share this
   * basis, so a config pattern naming the tests subtree excludes the dir walk even when its root is
   * the tests dir itself. Empty or undefined = dir-walk-root basis. The CLI derives it from the
   * config location; SDK callers walking arbitrary trees leave it unset.
   */
  scopeBase?: string;
  /**
   * A path LIST (the CLI's `paths` noun): the ALREADY-READ text, one path per line, relative to the
   * input dir or absolute — the caller's own VCS pipeline, jint never shells out. Same boundary as
   * `str`'s content: the SDK takes values, the caller does I/O (no spec, no magic "-" — a consumer
   * with a list file reads it and passes the text). No identity field: a list is not a judged
   * subject — its ENTRIES are the identities, and nothing in a report represents the list itself.
   * The list IS the input selection when no input is otherwise given (the changeset form); when an
   * input is also given, the list never selects.
   */
  paths?: { readonly content: string };
  /**
   * Element-scoped run (CLI `<file>@L<line>`): judge ONE inventory element of ONE file. The input
   * is exactly that file; the inventory narrows to the selected element, so element jobs fan out to
   * a single classifier call (all of the element's rules batched — fewer with --rule).
   * Whole-subject (files-target) rules never run element-scoped: their claim is about the file, not
   * the element — an explicit --rule naming one is a caller contradiction and fails setup. Dir
   * nouns and str subjects are incompatible by construction.
   */
  element?: {
    readonly path: string;
    readonly anchor?: number;
    readonly ranges?: readonly { readonly start: number; readonly end: number }[];
  };
}

/**
 * Why one target does not apply to one element. The reason is per (target, element) pair, so the
 * skip note can say precisely why no requested rule matched - never a generic parenthetical.
 */
function scopeSkipReason(target: string, element: InventoryElement): string {
  if (element.oversized === true) return "exceeds the size backstop";
  if (target === "comments") return "carries none";
  return `is a ${element.capture}`;
}

function scopeSkipNote(path: string, element: InventoryElement, rules: readonly Rule[]): string {
  const span = `L${element.span.start.line}-L${element.span.end.line}`;
  const mismatches = rules
    .map((rule) => {
      const targets = Array.isArray(rule.target) ? rule.target : [rule.target];
      return `${rule.name} measures ${targets.join(",")} (${element.label} ${scopeSkipReason(targets[0]!, element)})`;
    })
    .join(", ");
  return `${path}: ${element.label} (${span}) not measured - no requested rule applies: ${mismatches}; zero classifier calls were made for this selection`;
}

/**
 * Element-scope narrowing: the single file's inventory collapses to the selected element, so
 * element jobs fan out to ONE classifier call. A line anchor picks the innermost element a scoped
 * rule measures (see selectElement). A selector that names nothing (a line outside every span) is a
 * caller error — fail setup, naming what the file does contain. Elements no scoped rule targets
 * come back as `skipped` for the caller to name, never silence.
 */
function selectScopedElements(
  w: WalkedSubject,
  element: NonNullable<LintOptions["element"]>,
  scopedRules: readonly Rule[],
): { selected: InventoryElement[]; skipped: InventoryElement[] } {
  if (w.failed !== null)
    throw new SetupError("ELEMENT_NOT_FOUND", `cannot resolve element: ${w.failed}`);
  const coverage = w.inventory.map((e) => `L${e.span.start.line}-L${e.span.end.line}`).join(", ");
  let selected: InventoryElement[];
  if (element.anchor !== undefined) {
    // ANCHOR: the innermost CONTAINING element a scoped rule measures - containment, not enclosure
    // (never a degenerate range); a comment line resolves to the definition it documents.
    const anchor = selectElement(
      w.inventory,
      { line: element.anchor },
      { rules: scopedRules, path: element.path },
    );
    if (anchor === undefined)
      throw new SetupError(
        "ELEMENT_NOT_FOUND",
        `${element.path}: line ${element.anchor} is inside no element (elements cover: ${coverage})`,
      );
    selected = [anchor];
  } else {
    // RANGE: fully-enclosed only; each comma item resolves independently.
    selected = [];
    for (const range of element.ranges ?? []) {
      const enclosed = selectElements(w.inventory, range);
      if (enclosed.length === 0)
        throw new SetupError(
          "ELEMENT_NOT_FOUND",
          `${element.path}: no element fully enclosed in L${range.start}-L${range.end} (elements cover: ${coverage})`,
        );
      selected.push(...enclosed);
    }
  }
  const skipped = selected.filter(
    (candidate) => rulesForElement(scopedRules, candidate, element.path).length === 0,
  );
  return { selected, skipped };
}

/** A grammar of the run can replace an embedded one, so only the run's registry knows its captures. */
function assertTargetsAddressable(config: ResolvedConfig, registry: GrammarRegistry): void {
  for (const rule of config.rules) {
    for (const t of typeof rule.target === "string" ? [rule.target] : rule.target) {
      assertCaptureAddress(t, registry);
    }
  }
  for (const rule of config.customRules ?? []) {
    for (const t of targetNamesOf(rule)) assertCaptureAddress(t, registry);
  }
}

function assertInputSelected(
  options: LintOptions,
  pathsList: readonly string[] | undefined,
  input: string | string[] | undefined,
): void {
  if (
    options.str === undefined &&
    pathsList === undefined &&
    (input === undefined || input === "" || (Array.isArray(input) && input.length === 0))
  ) {
    throw new SetupError(
      "CONFIG_INVALID",
      "no input: pass an input path, declare piped stdin (str for one source, paths for a path list), or set input in the config",
    );
  }
}

function assertApiKeyForRules(ruleCount: number, options: LintOptions): void {
  if (ruleCount > 0 && options.classifier === undefined) assertEndpointKey();
}

/**
 * The run knobs: CLI flag > config key > default. Validated here (the SDK boundary) even when the
 * config already validated them - lint() takes options that never passed the loader.
 */
function resolveRunKnobs(options: LintOptions): { concurrency: number; timeout: number } {
  const concurrency = options.concurrency ?? options.config.concurrency ?? DEFAULT_CONCURRENCY;
  const timeout = options.timeout ?? options.config.timeout ?? DEFAULT_TIMEOUT;
  const problem = checkRunKnobs({
    concurrency,
    timeout,
    maxInputTokens: options.config.maxInputTokens,
    charsPerToken: options.config.charsPerToken,
    walkWorkers: options.walkWorkers,
  });
  if (problem !== null) throw new SetupError("CONFIG_INVALID", problem);
  return { concurrency, timeout };
}

/**
 * The classifier seam carries all three knobs - composition order is load-bearing: the limit caps
 * in-flight calls RUN-WIDE, the pacer spaces ARRIVALS (outside the limit, so a paced caller never
 * holds a slot), the timeout frees a slot when a call hangs.
 */
function pacedClassifier(
  options: LintOptions,
  knobs: { concurrency: number; timeout: number },
): Classifier {
  const injected = options.classifier;
  const classifier =
    injected ??
    createClassifier({
      log: options.log,
      cache: options.cache,
      timeout: knobs.timeout,
      sink: options.sink,
    });
  // An injected classifier is not the endpoint's: no token budget applies to it.
  const budget = injected === undefined ? TOKENS_PER_MINUTE : undefined;
  return withTokenRate(
    withLimit(withTimeout(classifier, knobs.timeout), knobs.concurrency),
    budget,
  );
}

type RunAdmission = Awaited<ReturnType<typeof resolveRunSubjects>>;

interface RunSetup {
  registry: GrammarRegistry;
  pathsList: string[] | undefined;
  input: string | string[] | undefined;
  rules: Rule[];
  customRules: CustomRule[];
  scopedRules: ReturnType<typeof scopeElementRules>;
}

interface RunProgress {
  answered: number;
  aborted: boolean;
}

function parseRunInput(options: LintOptions): {
  pathsList: string[] | undefined;
  input: string | string[] | undefined;
} {
  const pathsList = options.paths !== undefined ? parsePathsList(options.paths.content) : undefined;
  if (pathsList !== undefined && pathsList.length === 0) {
    throw new SetupError("LIST_EMPTY", "the path list selected no files (empty list)");
  }
  const input: string | string[] | undefined = options.input ?? options.config.input;
  assertInputSelected(options, pathsList, input);
  return { pathsList, input };
}

function chooseRules(options: LintOptions): {
  rules: Rule[];
  customRules: CustomRule[];
  scopedRules: ReturnType<typeof scopeElementRules>;
} {
  const { json: rules, custom: customRules } = partitionRules(
    [...options.config.rules],
    options.config.customRules ?? [],
    options.disable,
    options.only,
  );
  if (customRules.length > 0 && options.str !== undefined) {
    throw new SetupError(
      "CONFIG_INVALID",
      "callback rules run on file inputs only - a str subject has no element inventory, so every callback rule would resolve zero targets (drop them or use a file input)",
    );
  }
  return { rules, customRules, scopedRules: scopeElementRules(rules, options) };
}

async function* resolveRunSetup(options: LintOptions): AsyncGenerator<LintEvent, RunSetup> {
  const grammarNotes: string[] = [];
  const registry = await loadCustomGrammars(undefined, (note) => grammarNotes.push(note));
  for (const note of grammarNotes) {
    yield { type: "note", note };
  }
  assertTargetsAddressable(options.config, registry);
  const { pathsList, input } = parseRunInput(options);
  for (const warning of options.config.warnings ?? []) yield { type: "note", note: warning };
  const { rules, customRules, scopedRules } = chooseRules(options);
  yield { type: "rules", rules: [...rules, ...customRules].map(ruleDigest) };
  assertApiKeyForRules(rules.length + customRules.length, options);
  if (options.classifier === undefined && rules.length + customRules.length > 0) {
    for (const note of resolveEndpoint().notes) yield { type: "note", note };
  }
  return { registry, pathsList, input, rules, customRules, scopedRules };
}

async function* admitSubjects(
  options: LintOptions,
  setup: RunSetup,
): AsyncGenerator<LintEvent, RunAdmission> {
  const walkerNotes: string[] = [];
  const stats = inputStats();
  const admission = await resolveRunSubjects(
    options,
    setup.pathsList,
    setup.input,
    setup.rules,
    setup.customRules,
    setup.registry,
    (note) => walkerNotes.push(note),
    stats,
  );
  yield { type: "input", summary: stats.summary() };
  for (const line of renderInputSummary(stats.summary(), admission.scopes)) {
    yield { type: "note", note: line };
  }
  for (const note of unwalkedListEntryNotes(setup.pathsList, admission.subjects)) {
    yield { type: "note", note };
  }
  for (const note of walkerNotes) {
    yield { type: "note", note };
  }
  return admission;
}

type WalkedInventories = Awaited<ReturnType<typeof walkedInventories>>["walked"];

function coverageNotes(
  subjects: readonly Subject[],
  walked: WalkedInventories,
  registry: GrammarRegistry,
): string[] {
  const tally = new CoverageTally();
  for (const [i, { coverage }] of walked) {
    if (coverage !== undefined) tally.add(subjects[i]!.state.path, coverage);
  }
  return tally.notes(registry);
}

async function* walkSubjects(
  options: LintOptions,
  setup: RunSetup,
  admission: RunAdmission,
): AsyncGenerator<
  LintEvent,
  { walked: WalkedInventories; customResolved: ResolvedCustomTargets | undefined }
> {
  const { subjects } = admission;
  const { rules, customRules, registry, scopedRules } = setup;
  const inScopeFor = (rule: Rule | CustomRule, path: string): boolean =>
    ruleInScope(rule, path) && (rule.include !== undefined || admission.configAdmits(path));
  const { walked, skippedExtensions, poolFailed } = await walkedInventories(
    subjects,
    options,
    rules,
    customRules,
    registry,
    inScopeFor,
  );
  if (poolFailed) {
    yield {
      type: "note",
      note: POOL_FAILED_NOTE,
    };
  }
  if (skippedExtensions.size > 0) {
    yield { type: "note", note: sweepCoverageNote(skippedExtensions, registry) };
  }
  for (const note of coverageNotes(subjects, walked, registry)) yield { type: "note", note };
  if (options.element !== undefined) {
    const w = walked.get(0);
    if (w === undefined)
      throw new SetupError("ELEMENT_NOT_FOUND", "cannot resolve element: file did not walk");
    const { selected, skipped } = selectScopedElements(w, options.element, scopedRules);
    for (const element of skipped) {
      yield { type: "note", note: scopeSkipNote(options.element.path, element, scopedRules) };
    }
    walked.set(0, {
      inventory: selected,
      derived: w.derived,
      failed: null,
      failedCause: undefined,
    });
    // The selection this walk made IS the run's selection: the same scoped rules that judge the
    // elements state which ones they are. A second walk would be a second authority.
    yield { type: "selection", selected: selectedOf(options.element.path, selected) };
  }
  let customResolved: ResolvedCustomTargets | undefined;
  if (customRules.length > 0) {
    customResolved = resolveAllCustomTargets(
      customRules,
      elementsByPathOf(subjects, walked),
      sourceByPathOf(subjects, walked),
      registry,
      options.element === undefined,
    );
    if (!rules.some((r) => targetsFiles(r.target))) {
      retainTargetedContent(subjects, walked, customResolved);
    }
  }
  return { walked, customResolved };
}

async function* runSubjects(
  options: LintOptions,
  setup: RunSetup,
  admission: RunAdmission,
  walked: WalkedInventories,
  classifier: Classifier,
  progress: RunProgress,
): AsyncGenerator<LintEvent> {
  const { subjects } = admission;
  const byName = new Map(setup.scopedRules.map((s) => [s.name, s]));
  for (let i = 0; i < subjects.length && !progress.aborted; i += FILE_CONCURRENCY) {
    const results = await Promise.all(
      subjects
        .slice(i, i + FILE_CONCURRENCY)
        .map((subject, j) =>
          runSubject(
            subject,
            setup.scopedRules,
            classifier,
            () => progress.aborted,
            options.language,
            setup.registry,
            walked.get(i + j),
            admission.configAdmits(subject.state.path),
            options.config.maxInputTokens,
            options.config.charsPerToken,
          ),
        ),
    );
    for (let j = 0; j < results.length; j++) {
      const result = results[j]!;
      if (result.abort) progress.aborted = true;
      for (const event of subjectOutcomeEvents(result, subjects[i + j]!, byName, options)) {
        if (event.type === "classification" || event.type === "error") progress.answered++;
        yield event;
      }
    }
  }
}

/**
 * A run with inputs and rules that measured nothing because no rule's scope admitted any input is
 * an error, not a quiet pass: the notes name each file, this one line names the cause.
 */
function scopeEmptyError(setup: RunSetup, admission: RunAdmission): ClassifyError | null {
  const rules = [...setup.rules, ...setup.customRules];
  const { subjects } = admission;
  if (rules.length === 0 || subjects.length === 0) return null;
  const admitted = subjects.some((subject) => {
    const path = "path" in subject.state ? subject.state.path : "";
    return rules.some(
      (rule) =>
        ruleInScope(rule, path) && (rule.include !== undefined || admission.configAdmits(path)),
    );
  });
  if (admitted) return null;
  const patterns = [...new Set(rules.flatMap((rule) => rule.include ?? []))];
  const scope = patterns.length > 0 ? `rule include ${patterns.join(", ")}` : "the rules scope";
  return new ClassifyError(
    "SCOPE_EMPTY",
    "",
    `no input matched any rule's scope (${scope}; ${subjects.length} input${subjects.length === 1 ? "" : "s"} checked)`,
  );
}

async function* runCustomPhase(
  options: LintOptions,
  setup: RunSetup,
  customResolved: ResolvedCustomTargets,
  classifier: Classifier,
  progress: RunProgress,
  relations: Relations,
): AsyncGenerator<LintEvent> {
  const phase = await runCustomRules(
    setup.customRules,
    customResolved,
    classifier,
    () => progress.aborted,
    relations,
    options.config.maxInputTokens,
    options.config.charsPerToken,
  );
  for (const event of phase.events) {
    if (event.type === "classification" || event.type === "error") progress.answered++;
    yield event;
  }
  if (phase.fatal) progress.aborted = true;
}

export async function* lint(options: LintOptions): AsyncGenerator<LintEvent> {
  const relations = options.relations ?? absentRelations();
  try {
    const setup = yield* resolveRunSetup(options);
    const classifier = pacedClassifier(options, resolveRunKnobs(options));
    const admission = yield* admitSubjects(options, setup);
    const { walked, customResolved } = yield* walkSubjects(options, setup, admission);
    const progress: RunProgress = { answered: 0, aborted: false };
    yield* runSubjects(options, setup, admission, walked, classifier, progress);
    if (customResolved !== undefined && !progress.aborted) {
      yield* runCustomPhase(options, setup, customResolved, classifier, progress, relations);
    }
    if (progress.answered === 0 && !progress.aborted && options.element === undefined) {
      const error = scopeEmptyError(setup, admission);
      if (error !== null) yield { type: "error", error };
      for (const note of nothingMeasuredNotes(
        setup.scopedRules,
        admission.subjects,
        walked,
        (subject) => canProduceInventory(subject, options.language, setup.registry),
      )) {
        yield { type: "note", note };
      }
    }
    for (const note of relations.notes()) yield { type: "note", note };
  } finally {
    await relations.close();
  }
}

/**
 * Why a run measured nothing, one note per rule that had nothing to judge: no file reached the run,
 * or the files hold no element of the rule's target kind (a comment rule over code with no
 * comments). Rules that did have targets and were scoped out already carry their own scope notes.
 */
function nothingMeasuredNotes(
  rules: readonly Rule[],
  subjects: readonly Subject[],
  walked: ReadonlyMap<number, WalkedSubject>,
  canWalk: (subject: Subject) => boolean,
): string[] {
  if (subjects.length === 0) return ["no file reached the run, so no rule had anything to judge"];
  const notes: string[] = [];
  for (const rule of rules) {
    const targets = targetsOf(rule);
    // a rule scoped out of every subject already carries its scope note; one that judges whole subjects
    // always has a target
    const reachable = subjects.filter((subject) =>
      ruleInScope(rule, "path" in subject.state ? subject.state.path : ""),
    );
    if (reachable.length === 0) continue;
    if (reachable.some((subject) => judgesWholeSubject(rule, subject.kind, canWalk(subject))))
      continue;
    const found = [...walked.values()].some((w) =>
      w.inventory.some((element) => targets.some((target) => matchesTarget(target, element))),
    );
    if (!found) {
      notes.push(
        `rule '${rule.name}' targets ${targets.join(", ")}: no such element in the ${subjects.length} file${subjects.length === 1 ? "" : "s"} of this run, so there was nothing to measure`,
      );
    }
  }
  return notes;
}

/**
 * Path-list entries that produced no walked subject (missing, unreadable, non-source) are SIGNAL,
 * never silence: one note names each, the run continues around them.
 */
function unwalkedListEntryNotes(
  pathsList: readonly string[] | undefined,
  subjects: readonly Subject[],
): string[] {
  if (pathsList === undefined) return [];
  const subjectPaths = new Set(
    subjects.map((u) => ("path" in u.state ? u.state.path : "")).filter(Boolean),
  );
  return pathsList
    .filter((p) => !subjectPaths.has(p))
    .map((p) => `path list entry not found in the walk: ${p}`);
}

async function walkedInventories(
  subjects: readonly Subject[],
  options: LintOptions,
  rules: readonly Rule[],
  customRules: readonly CustomRule[],
  registry: GrammarRegistry,
  inScopeFor: (rule: Rule | CustomRule, path: string) => boolean,
): Promise<{
  walked: Map<number, WalkedSubject>;
  skippedExtensions: Set<string>;
  poolFailed: boolean;
}> {
  const skippedExtensions = new Set<string>();
  const walked = new Map<number, WalkedSubject>();
  // custom rules resolve their targets from the inventory (element roles only), so any in-scope
  // custom rule needs the walk just like a json-tier element rule
  const needsWalk = (subject: Subject): boolean =>
    canProduceInventory(subject, options.language, registry) &&
    (rules.some(
      (rule) =>
        inScopeFor(rule, subject.state.path) &&
        !judgesWholeSubject(
          rule,
          subject.kind,
          canProduceInventory(subject, options.language, registry),
        ),
    ) ||
      customRules.some((rule) => inScopeFor(rule, subject.state.path)));
  const todo = subjects.flatMap((subject, i) => (needsWalk(subject) ? [i] : []));
  const walkOptions: Omit<ClassifyFileOptionsDraft, "registry"> = {};
  if (options.language !== undefined) walkOptions.language = options.language;
  if (options.config.maxInputTokens !== undefined)
    walkOptions.maxInputTokens = options.config.maxInputTokens;
  if (options.config.charsPerToken !== undefined)
    walkOptions.charsPerToken = options.config.charsPerToken;
  const record = (i: number, w: WalkedSubject): void => {
    // a needed-but-grammar-less file is sweep coverage, not an error: name the extension in
    // the coverage note; the subject still classifies whole (files-target rules read raw source)
    if (w.failed !== null && w.failed.startsWith("no grammar mapping")) {
      skippedExtensions.add(unclaimedExtension(subjects[i]!.state.path));
    }
    walked.set(i, w);
  };
  const { results, poolFailed } = await walkAll(
    todo.map((i) => subjects[i]!),
    registry,
    walkOptions,
    options.walkWorkers,
  );
  todo.forEach((i, k) => record(i, results[k]!));
  return { walked, skippedExtensions, poolFailed };
}

/**
 * The retention guard is shape-robust on purpose: if the JSON target ever becomes an array form
 * (the TS grammar already allows one), "files" anywhere in the target still retains.
 */
function targetsFiles(target: Rule["target"]): boolean {
  return Array.isArray(target) ? target.includes("files") : target === "files";
}

/** A rule that judges files reads one no grammar claims, so it never requires a grammar. */
const judgesOnlyFiles = (rule: CustomRule): boolean => {
  const names = targetNamesOf(rule);
  return names.length > 0 && names.every((name) => name === "files");
};

function elementsByPathOf(
  subjects: readonly Subject[],
  walked: ReadonlyMap<number, WalkedSubject>,
): Map<string, readonly InventoryElement[]> {
  const byPath = new Map<string, readonly InventoryElement[]>();
  for (let i = 0; i < subjects.length; i++) {
    const w = walked.get(i);
    if (w !== undefined) byPath.set(subjects[i]!.state.path, w.inventory);
  }
  return byPath;
}

function sourceByPathOf(
  subjects: readonly Subject[],
  walked: ReadonlyMap<number, WalkedSubject>,
): Map<string, string> {
  const byPath = new Map<string, string>();
  for (let i = 0; i < subjects.length; i++) {
    if (walked.has(i)) byPath.set(subjects[i]!.state.path, subjects[i]!.state.content);
  }
  return byPath;
}

function retainTargetedContent(
  subjects: Subject[],
  walked: ReadonlyMap<number, WalkedSubject>,
  customResolved: ResolvedCustomTargets,
): void {
  const targetPaths = new Set<string>();
  for (const resolved of customResolved.values()) {
    if ("targets" in resolved) for (const t of resolved.targets) targetPaths.add(t.path);
  }
  for (let i = 0; i < subjects.length; i++) {
    const subject = subjects[i]!;
    if (walked.has(i) && !targetPaths.has(subject.state.path)) {
      subjects[i] = { kind: subject.kind, state: { ...subject.state, content: "" } };
    }
  }
}

/**
 * One note per skipped element, named the way every element in jint is named (path@L<line>, the
 * finding convention): a count-only note said the run was incomplete, never WHERE or WHAT was
 * skipped. The stable "skipped:" token is the machine-matchable marker — the note channel is plain
 * strings in the report contract, so there is no code field to match on.
 */
function oversizedSkipNote(path: string, skipped: OversizedElement): string {
  return (
    `${path}@L${skipped.span.start.line}` +
    ` skipped: ${skipped.capture} '${skipped.label}'` +
    (skipped.limit === undefined
      ? ` — ${skipped.chars} chars (over the ${MAX_ELEMENT_TOKENS}-token cap)`
      : ` — ${skipped.chars} chars (its call is over the ${skipped.limit}-token input window)`)
  );
}

/**
 * Turn a classification into a finding by applying the handle its composition was built with. The
 * handle is the same one that built the question, so the tier always describes the text the model
 * read.
 */
function applyHandle(streamed: ClassifyEvent, element: Element | undefined): Finding | undefined {
  const { event, handle } = streamed;
  if (handle === undefined || event instanceof ClassifyError || event.refused) return undefined;
  const outcome = handle(event);
  if (outcome === null) return undefined;
  return {
    rule: event.rule,
    input: event.input,
    value: event.value,
    severity: outcome.severity,
    note: outcome.message,
    undecided: outcome.undecided,
    probabilities: event.probabilities,
    confidence: event.confidence,
    choice: event.choice,
    cached: event.cached,
    location: element !== undefined ? { input: event.input, span: element.span } : undefined,
  };
}

/**
 * One subject's streamed outcome, in run order: oversized skips, the classifier's own notes, then
 * classifications - each reading that crosses its rule's handle becoming a finding.
 */
function* subjectOutcomeEvents(
  result: SubjectResult,
  subject: Subject,
  byName: ReadonlyMap<string, Rule>,
  options: LintOptions,
): Generator<LintEvent> {
  const path = "path" in subject.state ? subject.state.path : "subject";
  for (const skipped of result.oversized) {
    yield { type: "note", note: oversizedSkipNote(path, skipped) };
  }
  for (const note of result.notes) {
    yield { type: "note", note };
  }
  for (const streamed of result.events) {
    const { event, element } = streamed;
    if (event instanceof ClassifyError) {
      yield { type: "error", error: withLanguageHint(event, options) };
      continue;
    }
    yield { type: "classification", classification: { ...event, element } };
    // A refused reading has no value: no handle reads it, no finding follows.
    if (event.refused) continue;
    const finding = applyHandle(streamed, element);
    if (finding !== undefined) yield { type: "finding", finding };
  }
}

/**
 * Element scope: files-target rules are claims about the FILE, never one element — they cannot run
 * scoped. An explicitly-named one is a caller contradiction (say so); otherwise they are silently
 * out of the scoped set, like any rule whose target misses the subject.
 */
function scopeElementRules(rules: readonly Rule[], options: LintOptions): readonly Rule[] {
  if (options.element === undefined) return rules;
  const whole = rules.filter((rule) => judgesWholeSubject(rule, "file"));
  if (whole.length === 0) return rules;
  const demanded = new Set(whole.map((rule) => rule.name));
  const named = (options.only ?? []).find((name) => demanded.has(name));
  if (named !== undefined)
    throw new SetupError(
      "ELEMENT_NOT_FOUND",
      `rule ${named} judges whole files, not elements - element-scoped runs take inventory-scoped rules`,
    );
  return rules.filter((rule) => !judgesWholeSubject(rule, "file"));
}

/**
 * A str subject's grammar cannot be inferred from an extension — the subject path is synthetic
 * (str:stdin) — so a WALK_FAILED on the piped-stdin path without --language should say so: the fix
 * is declaring the grammar, not renaming a file.
 */
function withLanguageHint(error: ClassifyError, options: LintOptions): ClassifyError {
  if (
    error.code !== "WALK_FAILED" ||
    options.str === undefined ||
    options.language !== undefined ||
    // classify already names the --language remedy for extensionless (stdin) subjects
    error.message.includes("--language")
  ) {
    return error;
  }
  return new ClassifyError(
    error.code,
    error.input,
    error.message + " — declare the grammar with --language (e.g. --language typescript)",
    { cause: error },
  );
}

/** One subject's pipeline outcome: streamed classification events plus the abort flag. */
interface SubjectResult {
  events: ClassifyEvent[];
  abort: boolean;
  oversized: readonly OversizedElement[];
  notes: string[];
}

async function runSubject(
  subject: Subject,
  rules: readonly Rule[],
  classifier: Classifier,
  isAborted: () => boolean,
  language: string | undefined,
  registry: GrammarRegistry,
  walked: WalkedSubject | undefined,
  configAdmits: boolean,
  maxInputTokens: number | undefined,
  charsPerToken: number | undefined,
): Promise<SubjectResult> {
  const fileOptions: ClassifyFileOptionsDraft = {
    language,
    registry,
    // the walk-union gate: unscoped rules follow the config scope (see Admission)
    configAdmits,
  };
  if (maxInputTokens !== undefined) fileOptions.maxInputTokens = maxInputTokens;
  if (charsPerToken !== undefined) fileOptions.charsPerToken = charsPerToken;
  if (subject.parts !== undefined) fileOptions.parts = subject.parts;
  const result = await classifyFile(subject, rules, classifier, isAborted, fileOptions, walked);
  // Oversized elements are skipped by the classifier (no rules) — never silent: an in-band note
  // rides the same stream as classifications, and the reporters count it in the run summary.
  return {
    events: result.events,
    abort: result.fatal,
    oversized: result.oversized,
    notes: result.notes,
  };
}

/**
 * Whether a subject can produce an inventory at all: a file always can, a str only when a language
 * names its grammar (the flag, or the extension of the path it declared).
 */
function canProduceInventory(
  subject: Subject,
  declared: string | undefined,
  registry: GrammarRegistry,
): boolean {
  if (subject.kind === "file") return true;
  const path = "path" in subject.state ? subject.state.path : "";
  return (declared ?? languageOf(registry, path)) !== null;
}

/** A key the state sets itself: a part may not name it, so no caller rewrites the identity. */
const STATE_KEYS = ["path", "content", "source", "id", "includePath"] as const;

/**
 * The caller's parts for one subject: the record as given, or what the composer returns for the
 * str. Keys are sorted, because key order is part of the request and of the cache key.
 */
function statePartsOf(
  options: LintOptions,
  subject: { readonly path: string; readonly text: string },
): Readonly<Record<string, unknown>> {
  const given = options.stateParts;
  if (given === undefined) return {};
  const parts = typeof given === "function" ? given(subject) : given;
  for (const key of Object.keys(parts)) {
    if ((STATE_KEYS as readonly string[]).includes(key))
      throw new SetupError(
        "CONFIG_INVALID",
        `stateParts may not name '${key}': the state sets that key itself`,
      );
  }
  return Object.fromEntries(Object.entries(parts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** A str as one file subject: the piped-stdin path (identity str:stdin unless named). */
function strSubject(
  content: string,
  path?: string,
  parts?: Readonly<Record<string, unknown>>,
): Subject {
  const subject: Subject = {
    kind: "str",
    state: classifiedState({ path: path ?? "str:stdin", content }, undefined, parts),
  };
  return parts === undefined ? subject : { ...subject, parts };
}

async function collectSubjects<T>(subjects: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const u of subjects) out.push(u);
  return out;
}

/**
 * The sweep-coverage line, lint's own rendering of a walk's unclaimed files: what parses, then what
 * was seen and skipped - ONE note, extensions not paths, sorted (the capture verb instead emits one
 * raw skip event per skipped file; its callers fold). The "parses" side is the RUN's registry: what
 * a run can parse is what its registry claims.
 */
function sweepCoverageNote(unclaimed: Iterable<string>, registry: GrammarRegistry): string {
  const skipped = [...new Set(unclaimed)].sort();
  return (
    "parsing " +
    grammarExtensions(registry).join(", ") +
    " · not parsed (no grammar): " +
    skipped.join(", ")
  );
}

/**
 * One run's input resolution: the subjects, the walk's admission scopes (config + rule includes -
 * run.input attribution), and the config-scope predicate unscoped rules follow. `configAdmits` is
 * always-true for str (no path semantics to evaluate) and, under the unscoped option, for named
 * files and a path list; dir walks, file operands (including element scope) and a path list
 * otherwise evaluate the one predicate on their paths.
 */
interface Admission {
  readonly subjects: Subject[];
  readonly configAdmits: (path: string) => boolean;
  readonly scopes: readonly OwnedScope[];
}

/**
 * The changeset form, entry by entry: a missing, unreadable, or non-source path degrades to a
 * not-in-the-walk note (the caller names it below) - never a failed run.
 */
function isSkippableEntry(thrown: unknown): boolean {
  return (
    thrown instanceof SetupError &&
    ["ENTRYPOINT_NOT_FOUND", "ENTRYPOINT_UNREADABLE", "MISSING_GRAMMAR"].includes(thrown.code)
  );
}

async function subjectsFromPathsList(
  pathsList: readonly string[],
  requireGrammarFor: (path: string) => boolean,
): Promise<Subject[]> {
  const resolved: Subject[] = [];
  for (const entry of pathsList) {
    try {
      for await (const subject of resolveInput({
        input: [entry],
        inputType: "file",
        requireGrammarFor,
      })) {
        resolved.push(subject);
      }
    } catch (thrown) {
      if (isSkippableEntry(thrown)) continue;
      if (thrown instanceof SetupError) {
        throw new SetupError(thrown.code, thrown.message, {
          cause: thrown,
          detail: thrown.detail,
        });
      }
      throw new Error(`cannot read path list entry ${entry}`, { cause: thrown });
    }
  }
  return resolved;
}

/**
 * FILE-OPERAND SCOPES: the same one predicate as the walk, evaluated on each named path instead of
 * by the walker. A named file behind the config scope is measured by unscoped rules exactly as a
 * walked file is; a rule scope claims its files across the config exclude, as in the walk. The
 * denylist is a SAFETY scope, not a selector: naming a secret-shaped path does not hand its
 * contents to the classifier (pattern-level test; the PEM sniff stays walk-only - a named file with
 * an innocent name is explicit consent, like piped source).
 */
function admittedOperands(
  named: readonly string[],
  options: LintOptions,
  scopes: readonly OwnedScope[],
  configAdmits: (p: string) => boolean,
  stats: InputStats,
  onWalkNote: (note: string) => void,
): string[] {
  // the ONE claim test (the same claim predicate the walk uses - never a second
  // predicate): a rule claims the file when its include names it AND its own exclude does not
  // subtract it. Attribution rides the same answer: the claiming scope is the admitting scope.
  const claimingScope = (p: string): OwnedScope | undefined =>
    scopes.find((scope) => ruleScopeClaims(scope, p));
  const kept: string[] = [];
  for (const path of named) {
    const denied = denylistMatch(path, options.config.secretDenylist ?? SECRET_DENYLIST);
    if (denied !== null) {
      onWalkNote(
        `secret denylist skipped '${path}' (named operand; pattern '${denied}') - naming a secret-shaped path does not hand its contents to the classifier`,
      );
      continue;
    }
    const claim = claimingScope(path);
    // scope attribution for operands (run.input.admitted decomposes `included`): the config
    // scope when it admits, else the claiming rule scope - the same first-match order as the walk
    stats.tallyAdmit(configAdmits(path) ? "config" : (claim?.by ?? "config"));
    kept.push(path);
  }
  return kept;
}

async function resolveRunSubjects(
  options: LintOptions,
  pathsList: readonly string[] | undefined,
  input: string | string[] | undefined,
  rules: readonly Rule[],
  customRules: readonly CustomRule[],
  registry: GrammarRegistry,
  onWalkNote: (note: string) => void,
  stats: InputStats,
): Promise<Admission> {
  if (options.str !== undefined) {
    const path = options.str.path ?? "str:stdin";
    const parts = statePartsOf(options, { path, text: options.str.content });
    return {
      subjects: [strSubject(options.str.content, options.str.path, parts)],
      configAdmits: () => true,
      scopes: [],
    };
  }
  if (options.stateParts !== undefined)
    throw new SetupError(
      "CONFIG_INVALID",
      "stateParts applies to a str input: a path run has one subject per file, and the parts would be the same for all of them",
    );
  const { options: walkOptions, configAdmits: scopeAdmits } = walkInputOptions({
    config: options.config,
    rules: [...rules, ...customRules],
    exclude: options.exclude,
    scopeBase: options.scopeBase,
    onNote: onWalkNote,
    stats,
  });
  const operandAdmits = options.unscoped === true ? () => true : scopeAdmits;
  const applies = (rule: ScopeKeys, p: string) =>
    ruleInScope(rule, p) && (rule.include !== undefined || operandAdmits(p));
  const requireGrammarFor = (p: string) =>
    customRules.some((rule) => applies(rule, p) && !judgesOnlyFiles(rule)) ||
    rules.some((rule) => applies(rule, p) && !judgesWholeSubject(rule, "file"));
  if (pathsList !== undefined && (input === undefined || input === "")) {
    return {
      subjects: await subjectsFromPathsList(pathsList, requireGrammarFor),
      configAdmits: operandAdmits,
      scopes: [],
    };
  }
  const scopes = walkOptions.include!;
  const elementPinned = options.element !== undefined;
  const resolvedKind =
    Array.isArray(input) || elementPinned
      ? "file"
      : (options.inputType ?? (await inferKind(input as string)));
  const resolve = (inp: string | string[], inputType: InputKind | undefined) =>
    collectSubjects(
      resolveInput({
        input: inp,
        inputType,
        ...walkOptions,
        registry,
        requireGrammarFor,
      }),
    );
  if (resolvedKind === "file") {
    const named = Array.isArray(input)
      ? [...input]
      : [elementPinned ? options.element!.path : (input as string)];
    const kept = admittedOperands(named, options, scopes, operandAdmits, stats, onWalkNote);
    const subjects = kept.length === 0 ? [] : await resolve(kept, "file");
    return { subjects, configAdmits: operandAdmits, scopes };
  }
  const subjects = await resolve(input as string | string[], options.inputType);
  return { subjects, configAdmits: scopeAdmits, scopes };
}

/** Cheap edit distance for close-match suggestions over rule names. */
function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [
    i,
    ...Array<number>(b.length).fill(0),
  ]);
  for (let j = 0; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
  return dp[a.length]![b.length]!;
}

/**
 * The nearest known name within a typo's distance (<= max(2, a third of the guess)); undefined when
 * no candidate is close — a legitimate no-suggestion. Distance computation ONLY: the detail carries
 * the data, the consumer's emitter renders the prose.
 */
export function closestName(name: string, known: ReadonlySet<string>): string | undefined {
  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of known) {
    const distance = editDistance(name, candidate);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best !== undefined && bestDistance <= Math.max(2, Math.floor(name.length / 3))
    ? best
    : undefined;
}

/** The unknown-name SetupError with its structured detail: the valid vocabulary + closest match. */
function unknownRuleError(name: string, known: ReadonlySet<string>): SetupError {
  const suggest = closestName(name, known);
  return new SetupError("CONFIG_INVALID", `unknown rule "${name}"`, {
    detail: {
      kind: "unknown-rule",
      valid: [...known],
      suggest,
    },
  });
}

/**
 * The pure selection half of rule partitioning: disable/only set membership, nothing more. No
 * validation, no throw — shared by the run (after it validates) and the CLI's rules pre-print, so
 * the block always shows exactly the set the run will classify.
 */
export function selectRules(
  jsonRules: readonly Rule[],
  customRules: readonly CustomRule[],
  disable: readonly string[] | undefined,
  only: readonly string[] | undefined,
): { json: Rule[]; custom: CustomRule[] } {
  const disabled = disable !== undefined && disable.length > 0 ? new Set(disable) : null;
  const wanted = only !== undefined && only.length > 0 ? new Set(only) : null;
  const keep = (rule: { name: string }): boolean =>
    (disabled === null || !disabled.has(rule.name)) && (wanted === null || wanted.has(rule.name));
  return { json: jsonRules.filter(keep), custom: customRules.filter(keep) };
}

function partitionRules(
  jsonRules: readonly Rule[],
  customRules: readonly CustomRule[],
  disable: readonly string[] | undefined,
  only: readonly string[] | undefined,
): { json: Rule[]; custom: CustomRule[] } {
  validateRuleSelection(jsonRules, customRules, disable, only);
  return selectRules(jsonRules, customRules, disable, only);
}

/**
 * The validation half of partitionRules, shared with the CLI's pre-flight: an unknown disable/only
 * name throws before the rubric pre-print, so the error is never buried under the block.
 */
export function validateRuleSelection(
  jsonRules: readonly Rule[],
  customRules: readonly CustomRule[],
  disable: readonly string[] | undefined,
  only: readonly string[] | undefined,
): void {
  const known = new Set([...jsonRules, ...customRules].map((rule) => rule.name));
  for (const name of disable ?? []) if (!known.has(name)) throw unknownRuleError(name, known);
  for (const name of only ?? []) if (!known.has(name)) throw unknownRuleError(name, known);
}

/**
 * The run pointer: the run-store dir this run's captures landed in, and its id (the dir name).
 * run() sets id/dir for every run it owns; collectReport alone sets no run, since a bare event
 * stream holds no transaction. run.input (the input accounting) rides whenever a walk happened - a
 * capture-less run reports input alone.
 */
export interface RunPointer {
  id?: string;
  dir?: string;
  /** The input accounting (run.input): how many files, and why not all were measured. */
  input?: InputSummary;
  /** The model that answered. Absent when no call was made. */
  model?: string;
  /** Wall time of the run in milliseconds, up to the end of classification. */
  durationMs?: number;
  /** The run's page in the running UI server for the store it was written to; absent when none runs. */
  url?: string;
  /** Input, output and cached tokens summed over the run's classifier responses. */
  usage?: { input: number; output: number; cached: number };
}

export interface LintReport {
  classifications: Classification[];
  findings: Finding[];
  /** Per-subject failures of the request to the classifier: the subject produced no classification. */
  errors: ClassifyError[];
  /** In-band degradation notes (oversized elements skipped): counted in the run summary. */
  notes: string[];
  /** The self-description of every rule that ran (defaults + config-authored). */
  rules: RuleDigest[];
  /**
   * The run pointer: the identity of the record run() owns, and the input accounting it carries.
   * Absent when the event stream was collected outside a run transaction (collectReport alone).
   * Consumers join findings to judged text via run.dir's captures (finding.input == capture
   * state.id); identity itself comes from the URL/dir, never this field.
   */
  run?: RunPointer;
  /**
   * The element-scoped selection's resolved subjects (path@L runs): WHICH element each selector
   * captured, as the run's own walk resolved it under the run's scoped rules. Absent on unscoped
   * runs - a walk judges many subjects, none "selected".
   */
  selected?: SelectedElement[];
}

async function gatherEvents(
  events: AsyncIterable<LintEvent>,
): Promise<{ report: LintReport; inputSummary: InputSummary | null }> {
  const report: LintReport = {
    classifications: [],
    findings: [],
    errors: [],
    notes: [],
    rules: [],
  };
  let inputSummary: InputSummary | null = null;
  for await (const event of events) {
    if (event.type === "classification") report.classifications.push(event.classification);
    else if (event.type === "finding") report.findings.push(event.finding);
    else if (event.type === "error") report.errors.push(event.error);
    else if (event.type === "note") report.notes.push(event.note);
    else if (event.type === "rules") report.rules = event.rules;
    else if (event.type === "input") inputSummary = event.summary;
    else if (event.type === "selection") report.selected = event.selected;
  }
  return { report, inputSummary };
}

function sortReport(report: LintReport): void {
  const idFile = (input: string): string => input.split("#")[0] ?? input;
  const spanKey = (f: Finding): number => f.location?.span.startByte ?? -1;
  const lineKey = (f: Finding): number => f.location?.span.start.line ?? -1;
  const classificationSpan = (m: Classification): number => m.element?.span.startByte ?? -1;
  report.findings.sort(
    (a, b) =>
      idFile(a.input).localeCompare(idFile(b.input)) ||
      spanKey(a) - spanKey(b) ||
      lineKey(a) - lineKey(b) ||
      a.input.localeCompare(b.input) ||
      a.rule.localeCompare(b.rule),
  );
  report.classifications.sort(
    (a, b) =>
      idFile(a.input).localeCompare(idFile(b.input)) ||
      classificationSpan(a) - classificationSpan(b) ||
      a.input.localeCompare(b.input) ||
      a.rule.localeCompare(b.rule) ||
      (a.element?.kind ?? "").localeCompare(b.element?.kind ?? "") ||
      (a.refused ? 1 : 0) - (b.refused ? 1 : 0) ||
      (a.refused || b.refused ? 0 : a.value - b.value),
  );
  report.errors.sort(
    (a, b) =>
      idFile(a.input).localeCompare(idFile(b.input)) ||
      a.code.localeCompare(b.code) ||
      a.message.localeCompare(b.message) ||
      a.input.localeCompare(b.input),
  );
  report.notes.sort((a, b) => a.localeCompare(b));
}

/**
 * The report's input accounting, and nothing more: identity and usage belong to the run transaction
 * that owns the record (run() attaches them). A bare event stream knows neither.
 */
function attachInput(report: LintReport, inputSummary: InputSummary | null): void {
  if (inputSummary !== null) report.run = { input: inputSummary };
}

export async function collectReport(events: AsyncIterable<LintEvent>): Promise<LintReport> {
  const { report, inputSummary } = await gatherEvents(events);
  sortReport(report);
  attachInput(report, inputSummary);
  return report;
}
