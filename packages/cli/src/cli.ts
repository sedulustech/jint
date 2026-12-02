#!/usr/bin/env bun
/**
 * Jint CLI — the terminal as SDK client (design §4).
 *
 * Exit codes (computed once, here, TYPE-driven): 0 clean 1 error-severity findings 2 SetupError
 * (usage/config: bad flags, CONFIG_INVALID, ENTRYPOINT__, LIST__) 3 InternalError 4 an escaped
 * ClassifyError (the run happened but classified nothing — CI never passes an unclassified or
 * half-classified run)
 *
 * Stream discipline (clig): stdout carries findings — the report and its summary; stderr carries
 * the run's own errors and diagnostics — setup failures, failed subjects — plus structured logs
 * (default silent; --debug). Every stderr line routes through emit(), the one writer of the `jint:
 * ` prefix; the SDK's strings arrive unprefixed. Either stream stays usable with the other
 * discarded.
 */

import { existsSync, fstatSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  ClassifyError,
  InternalError,
  SetupError,
  noRulesAdvice,
  captureStreamFor,
  describeComposition,
  explain,
  checkRunKnobs,
  recentRuns,
  readClassification,
  readOriginal,
  runsBase,
  RUN_PARTIAL_SUFFIX,
  selectRules,
  validateRuleSelection,
  assertEndpointKey,
  exportSkills,
  listDocs,
  readDoc,
  knownLanguages,
  loadConfig,
  renderJson,
  renderInputSummary,
  walkScopes,
  renderLines,
  run as runTransaction,
  runRecord,
  findConfigFile,
  selectionEcho,
  startUi,
  askRelations,
  innermostContaining,
  pathBase,
  type CapturedElement,
  type ClassificationEdit,
  type Finding,
  type InputKind,
  type LintReport,
  type RelationKind,
  type ResolvedConfig,
  type Run,
  type SelectedElement,
  parseEdit,
  decompose,
  reclassify,
  AddressError,
  VERSION as version,
  abandonedWalkWorkers,
} from "@jint/sdk";
import { Type as TypeBoxType } from "@sinclair/typebox";
import { Value as TypeBoxValue } from "@sinclair/typebox/value";
import { catalog, provideVirtualModules } from "./baseline.ts";
import { EXIT } from "./exit.ts";

export { EXIT_CODES } from "./exit.ts";
import { log, setLogLevel } from "./logger.ts";
import {
  captureJsonChunks,
  captureLines,
  emit,
  printSelection,
  COVERAGE_ACTION_MESSAGE,
  emitLines,
  providerLog,
  writeStdout,
  type InputForm,
  printRules,
  scopeLines,
  printRulesJson,
  printRulesStdout,
  usageError,
} from "./output.ts";

/**
 * The flag table — the ONE source for the flag vocabulary. Every projection is a mechanical map
 * over this table: the TypeBox parser schema (value types), parseArgs' options spec, KNOWN_FLAGS
 * (names + aliases), VALUED_FLAGS (type !== "boolean"), and the help Options section (arg + blurb).
 * `type` is the value shape: "boolean" flags take no value; "string" takes ONE value per
 * occurrence; "string[]" ACCUMULATES one value per occurrence (--rule a --rule b). `arg` is the
 * help-display placeholder for the value token; `aliases` are single-char dash aliases.
 */
export const FLAGS = {
  "--language": {
    type: "string",
    arg: "<id>",
    blurb: "grammar for piped or extensionless input",
    example: "--language python",
  },
  "--config": {
    type: "string",
    arg: "<path>",
    blurb: "the config file to use",
    example: "--config ci/jint.config.json",
  },
  "--exclude": {
    type: "string[]",
    arg: "<glob>",
    blurb: "skip inputs that match a glob (repeatable)",
    example: '--exclude "**/*.gen.ts"',
  },
  "--disable": {
    type: "string[]",
    arg: "<name>",
    blurb: "turn a rule off (repeatable)",
    example: "--disable is_short",
  },
  "--rule": {
    type: "string[]",
    arg: "<name>",
    blurb: "only this rule (repeatable)",
    example: "--rule is_short",
    verbBlurb: {
      run: "run only these rules (repeatable)",
      capture: "mark the population of one rule",
    },
  },
  "--concurrency": {
    type: "string",
    arg: "<n>",
    blurb: "the most classifier calls in flight",
    example: "--concurrency 8",
  },
  "--walk-workers": {
    type: "string",
    arg: "<n>",
    blurb: "the threads that parse files",
    example: "--walk-workers 4",
  },
  "--timeout": {
    type: "string",
    arg: "<secs>",
    blurb: "the time limit for one classifier call, in seconds",
    example: "--timeout 60",
  },
  "--queries": {
    type: "string",
    arg: "<file.scm>",
    blurb: "extraction queries that replace the grammar's",
    example: "--queries my.scm",
    verbs: ["capture", "rules"],
  },
  "--grammar": {
    type: "string",
    arg: "<dir>",
    blurb: "a custom grammar for this call",
    example: "--grammar ./grammars/ini",
    verbs: ["capture", "rules"],
  },
  "--last": {
    type: "string",
    arg: "<n>",
    blurb: "how many of the newest runs to list",
    example: "--last 10",
    verbExample: { runs: "jint runs list --last 10" },
    verbs: ["runs"],
  },
  "--json": {
    type: "boolean",
    blurb: "print the report as JSON",
    verbBlurb: { runs: "print the store's record as JSON" },
    example: "--json",
    verbExample: { runs: "jint runs show <run> <classification> --json" },
  },
  "--dry-run": {
    type: "boolean",
    blurb: "list the rules that would run, then exit",
    example: "--dry-run",
  },
  "--unscoped": {
    type: "boolean",
    blurb: "measure named files outside the config scope",
    example: "--unscoped",
    verbs: ["run"],
  },
  "--no-cache": {
    type: "boolean",
    blurb: "ask every question, skip the answer cache",
    example: "--no-cache",
    verbs: ["run"],
  },
  "--no-header": {
    type: "boolean",
    blurb: "hide the rules and scope header",
    example: "--no-header",
    verbs: ["run"],
  },
  "--debug": {
    type: "boolean",
    blurb: "print structured debug logs",
    example: "--debug",
  },
  "--help": {
    type: "boolean",
    aliases: ["-h"],
    blurb: "show this help",
    example: "--help",
  },
  "--version": {
    type: "boolean",
    blurb: "print the version",
    example: "--version",
  },
} as const;

/** CLI args boundary - the schema is DERIVED from FLAGS, never a second hand-written shape. */
export const CLI_ARGS_SCHEMA = TypeBoxType.Object(
  Object.fromEntries(
    Object.entries(FLAGS).map(([name, flag]) => [
      name.slice(2),
      flag.type === "boolean"
        ? TypeBoxType.Optional(TypeBoxType.Boolean())
        : flag.type === "string[]"
          ? TypeBoxType.Optional(TypeBoxType.Array(TypeBoxType.String()))
          : TypeBoxType.Optional(TypeBoxType.String()),
    ]),
  ),
);

/**
 * The parsed args' static view, derived from the same table in the type system: "string[]" ->
 * string[], "string" -> string, "boolean" -> boolean; every key optional (parseArgs omits unset
 * flags). The schema above and this type are both projections of FLAGS — they cannot drift.
 */
type CliArgs = {
  [K in keyof typeof FLAGS as K extends `--${infer Name}`
    ? Name
    : never]?: (typeof FLAGS)[K]["type"] extends "string[]"
    ? string[]
    : (typeof FLAGS)[K]["type"] extends "string"
      ? string
      : boolean;
};

/**
 * ParseArgs' options spec, derived from FLAGS: value flags take one token per occurrence;
 * "string[]" accumulates (values: string[]); a single-char alias becomes parseArgs' short.
 */
const PARSE_ARGS_OPTIONS: {
  [name: string]: { type: "string" | "boolean"; multiple?: boolean; short?: string };
} = Object.fromEntries(
  Object.entries(FLAGS).map(([name, flag]) => [name.slice(2), parseArgsOptionsSpec(flag)]),
);

/**
 * ParseArgs' options spec for one flag, branched whole literals: the declared return type puts each
 * literal under excess-property checking, and parseArgs keys on multiple/short, so a
 * present-undefined key must not be produced.
 */
function parseArgsOptionsSpec(flag: (typeof FLAGS)[keyof typeof FLAGS]): {
  type: "string" | "boolean";
  multiple?: boolean;
  short?: string;
} {
  const type = flag.type === "boolean" ? ("boolean" as const) : ("string" as const);
  if ("aliases" in flag) return { type, short: (flag.aliases as readonly string[])[0]!.slice(1) };
  if (flag.type === "string[]") return { type: "string", multiple: true };
  return { type };
}

/**
 * One aligned two-column help block: the left column pads to the widest entry, the right column
 * wraps on spaces at the terminal width with continuations indented to the left column.
 */
function helpRows(rows: readonly { left: string; right: string }[]): string {
  const leftWidth = Math.max(...rows.map((row) => row.left.length)) + 2;
  const textWidth = 100 - (leftWidth + 2);
  return rows
    .map((row) => {
      const lines: string[] = [];
      let line = "";
      for (const word of row.right.split(" ")) {
        const candidate = line === "" ? word : `${line} ${word}`;
        if (line !== "" && candidate.length > textWidth) {
          lines.push(line);
          line = word;
        } else {
          line = candidate;
        }
      }
      if (line !== "") lines.push(line);
      const indent = " ".repeat(leftWidth + 2);
      return lines
        .map((text, i) => (i === 0 ? `  ${row.left.padEnd(leftWidth)}${text}` : `${indent}${text}`))
        .join("\n");
    })
    .join("\n");
}

/** Derived from FLAGS so a flag cannot exist in the parser and be missing from the help. */
const OPTION_ROWS = Object.entries(FLAGS).map(([name, flag]) => ({
  left:
    ("aliases" in flag ? `${flag.aliases[0]}, ` : "") +
    name +
    ("arg" in flag ? ` ${flag.arg}` : ""),
  right: flag.blurb,
}));

/**
 * The verb table — the ONE source for the command vocabulary and the position rule: the FIRST
 * positional IS the command (run, ui, capture, skills, docs); the rest are its operands. There is
 * no implicit verb: a missing or unknown first positional is a usage error naming `jint run
 * <operands>`. Only the first positional is a verb: after `run`, every operand is a target, so a
 * verb name there is a path. `flags` names the flags the verb accepts beyond the global three
 * (--help, --version, --debug); run takes every unmarked flag (a flag may carry its own `verbs`
 * marker in FLAGS — --queries and --grammar are capture's). `example`/`blurb` render into the help
 * Usage section.
 */
export const VERBS = {
  run: {
    example: "jint run src/",
    blurb: "classify files and report the findings",
  },
  ui: {
    example: "jint ui serve",
    blurb: "serve the run UI, opened on the newest run",
    flags: [],
  },
  runs: {
    example: "jint runs list",
    blurb: "list the newest runs, or show one classification's request",
    flags: ["last", "json"],
  },
  capture: {
    example: "jint capture doc.md",
    blurb: "print what jint extracts from a file, without classifying",
    flags: ["json", "queries", "grammar", "config", "exclude", "rule", "walk-workers"],
  },
  skills: {
    example: "jint skills export .claude/skills",
    blurb: "write the agent skills that ship with jint to a directory",
    flags: [],
  },
  docs: {
    example: "jint docs config",
    blurb: "print a doc that ships with jint",
    flags: [],
  },
  rules: {
    example: "jint rules explain is_greppable src/",
    blurb: "compose one rule's question for the subjects a path holds",
    flags: ["json", "config", "queries", "grammar"],
  },
  relations: {
    example: "jint relations callers src/date.ts@L12",
    blurb: "ask the language server what stands around one element",
    flags: ["json", "config"],
  },
} as const;

export type Verb = keyof typeof VERBS;

/**
 * The usage rows come from the table dispatch reads, so the printed text cannot drift from the
 * parse.
 */
const VERB_ROWS = Object.values(VERBS).map((verb) => ({
  left: verb.example,
  right: verb.blurb,
}));

/**
 * Resolve the verb off the positionals, exactly one level: the FIRST positional must be in the
 * table — it is the command, and everything after it is the verb's operands. Null when it is not
 * (or there is no positional at all): there is NO implicit verb; the caller reports the usage error
 * naming the `jint run <operands>` form.
 */
export function resolveVerb(positionals: readonly string[]): { name: Verb; rest: string[] } | null {
  const first = positionals[0];
  if (first !== undefined && Object.hasOwn(VERBS, first))
    return { name: first as Verb, rest: positionals.slice(1) };
  return null;
}

const GLOBAL_FLAGS: ReadonlySet<string> = new Set(["help", "version", "debug"]);

/**
 * A flag the invocation's verb does not take, or null. Two halves, both table-driven: a flag's own
 * `verbs` marker (FLAGS) may exclude verbs even run; a verb's `flags` list (VERBS) admits beyond
 * the global three, and run (no list) takes every unmarked flag. Loud, naming the flag — a parsed
 * flag that silently does nothing is a failure mode, not a convenience.
 */
export function verbFlagProblem(verb: Verb, cliArgs: CliArgs): string | null {
  for (const key of Object.keys(cliArgs) as (keyof CliArgs & string)[]) {
    if (cliArgs[key] === undefined) continue;
    const problem = flagRefusal(verb, key);
    if (problem !== null) return problem;
  }
  return null;
}

/** Why a verb refuses a flag (named without its dashes), or null when it takes it. */
function flagRefusal(verb: Verb, key: string): string | null {
  if (GLOBAL_FLAGS.has(key)) return null;
  const admitted = (VERBS[verb] as { flags?: readonly string[] }).flags;
  const entry = (FLAGS as Record<string, { verbs?: readonly string[] }>)[`--${key}`];
  if (entry?.verbs !== undefined && !entry.verbs.includes(verb))
    return `--${key} is a ${entry.verbs.join("/")} flag - see jint --help`;
  if (admitted !== undefined && !admitted.includes(key))
    return `--${key} does not apply to ${verb} - see jint --help`;
  return null;
}

/** The flags the CLI takes for every verb. The reference lists them once, not under each verb. */
export const GLOBAL_FLAG_NAMES: readonly string[] = [...GLOBAL_FLAGS].map((key) => `--${key}`);

/**
 * One runnable example of a flag under a verb: the verb's example with the flag added, or the
 * verb's example itself when it already shows the flag. The reference prints it and a test parses
 * it.
 */
export function flagExample(verb: Verb, flagName: string): string {
  const own = (FLAGS as Record<string, { verbExample?: Record<string, string> }>)[flagName]!
    .verbExample?.[verb];
  if (own !== undefined) return own;
  const stem = VERBS[verb].example.replace(/ -$/, "");
  return stem.includes(flagName)
    ? stem
    : `${stem} ${(FLAGS as Record<string, { example: string }>)[flagName]!.example}`;
}

/** What a flag does under a verb: the verb's own wording when the flag has one, else its blurb. */
export function flagBlurb(verb: Verb, flagName: string): string {
  const spec = (FLAGS as Record<string, { blurb: string; verbBlurb?: Record<string, string> }>)[
    flagName
  ]!;
  return spec.verbBlurb?.[verb] ?? spec.blurb;
}

/** The flags a verb takes beyond the global ones: the one rule verbFlagProblem also applies. */
export function flagsOfVerb(verb: Verb): string[] {
  return Object.keys(FLAGS).filter(
    (name) => !GLOBAL_FLAGS.has(name.slice(2)) && flagRefusal(verb, name.slice(2)) === null,
  );
}

/**
 * The noun table — the ONE source for the noun vocabulary and the position rule: after run, a noun
 * is the FIRST operand when the next operand is exactly the payload; every other operand is a
 * target, noun names included. The noun's next positional is the payload — exactly `payload` ("-",
 * the declared stdin read; there is no inline payload) — and nothing follows the payload. Dispatch
 * reads this table; no per-noun branch may exist. `example`/`blurb` render into the help Usage
 * section; `hint` names the remedy when a payload arrives in a now-dead form. str and paths are
 * INPUT nouns — they declare how run reads piped stdin; there are no others, and capture and serve
 * take none (no stdin interaction).
 */
export const NOUNS = {
  str: {
    payload: "-",
    example: "cat snippet.ts | jint run str -",
    blurb: "piped stdin as one subject",
  },
  paths: {
    payload: "-",
    example: "git diff --name-only HEAD~1 | jint run paths -",
    blurb: "a path list from piped stdin",
    hint: "a list file is piped: jint run paths - < list.txt",
  },
} as const;

/**
 * The words `run` reserves for a RECORDED reading, where the nouns select the kind of new input.
 * Each answers a classification already in a run and addresses it by its id: the rule, the input
 * and the element come from the report. A path with one of these names needs its `./` prefix.
 */
export const READING_SUBCOMMANDS = {
  reclassify: {
    operands: "<run-id> <classification-id>",
    example: "jint run reclassify <run-id> <classification-id> -",
    blurb: "classify one recorded reading again, filed as the agent's",
    flags: ["json"],
  },
  decompose: {
    operands: "<run-id> <classification-id>",
    example: "jint run decompose <run-id> <classification-id>",
    blurb: "rank the parts where the defect sits",
    flags: ["json"],
  },
} as const;

/** The Usage section's rows for run's recorded-reading words, derived from the same table. */
const READING_ROWS = Object.values(READING_SUBCOMMANDS).map((sub) => ({
  left: sub.example,
  right: `run ${sub.blurb}`,
}));

/** The Usage section's noun rows, derived from the same table dispatch reads. */
const NOUN_ROWS = Object.values(NOUNS).map((noun) => ({ left: noun.example, right: noun.blurb }));

/** "jint run str - = piped stdin, one str subject; jint run paths - = a path LIST from piped stdin" */

/**
 * "jint run str - (piped stdin, one str subject) or jint run paths - (a path LIST from piped
 * stdin)"
 */
const NOUN_FORMS = Object.entries(NOUNS)
  .map(([name, noun]) => `jint run ${name} ${noun.payload} (${noun.blurb})`)
  .join(" or ");

/**
 * ONE dash-positional vocabulary, used by BOTH scan sites (the first-positional check in runCli and
 * the operand scan in resolveCliInput): a bare '-' names the input-noun forms (a dash is a payload,
 * a payload needs its noun); anything else dash-leading and unresolvable is a mistyped flag - name
 * the token.
 */
function dashPositionalError(token: string): string {
  if (token === "-") {
    return `bare '-' is undeclared - the noun comes first, then '-': ${NOUN_FORMS}`;
  }
  return `unknown option or missing path '${token}' - see jint --help`;
}

/** The full help text; the Options section is DERIVED from FLAGS. Exported for the derivation tests. */
export const HELP = `jint  - lint by AI-classifier judgments: classifies code with AI-classifier judgments; rules in, findings out.

Usage:
${helpRows([
  ...VERB_ROWS,
  ...NOUN_ROWS,
  ...READING_ROWS,
  { left: "jint run", right: "no operand: input comes from the discovered config" },
])}

Verbs - the FIRST positional IS the command (run, ui, capture, skills, docs); everything after it is the
verb's operands. There is no implicit verb: a missing or unknown first positional is a usage
error naming the jint run form. After run, an operand is a target path UNLESS it is one of the
reserved words below (str, paths, reclassify, decompose); a path of that name takes a ./ prefix.

Readings - run reclassify and run decompose answer a classification already recorded in a run.
Both address it by the classification id in the report, so the rule, the input and the element
are never retyped:
  jint run reclassify <run-id> <classification-id> [-]   ask again; the edit is stdin behind -
  jint run decompose <run-id> <classification-id>        rank the parts the defect sits in

Nouns - str and paths are run's INPUT nouns; a noun is the FIRST operand of run when the next
operand is exactly '-', and nothing follows the payload:
  jint run str -                 one str subject from piped stdin
  jint run paths -               a path LIST from piped stdin (jint run paths - < list.txt)
  jint run src/a.ts              a path: dir if a directory, else file - never content-sniffed
  jint run -- --weird.ts         -- ends flag parsing for dash-paths
Any other operand is a target, so a file named str or a directory named skills runs as given;
anything after a noun's payload is a usage error naming the correct form.

Scope - named files and a path list are scope-checked: the config's rules scope
(rules.include/exclude) applies to them, and a file it excludes is skipped with a note.
--unscoped measures them as given; a rule's own include/exclude still applies.

Element-scoped runs - address one element directly:
  jint run src/a.ts@L58          the innermost element a rule measures at line 58 (one call)
  jint run src/a.ts@L58-L70      every element FULLY ENCLOSED in [s,e] (comma list: each item
                                 independent; a range enclosing none is an error naming the
                                 file's element spans)
Finding lines paste back as file@L<line> (or file@L<start>-L<end> for a multi-line element) -
element ids are never selectable; a finding's @L is pre-edit (edits shift lines): re-check at the
CURRENT line.

Options:
${helpRows(OPTION_ROWS)}

Exit codes: 0 clean, 1 error findings, 2 usage/config, 3 internal, 4 zero classifications.

`;

/** The `valid:` list cap: at most six names, then ` ...` ONLY when names were cut. */
const VALID_LIST_CAP = 6;

/**
 * The rendered line for a thrown error: the message leads, structured segments follow on " - "
 * separators (the flag-origin label, the capped valid list, a did-you-mean), no em-dashes. The
 * invalid-rule detail replaces the schema prose with the one line that names the rule and field;
 * the full joined TypeBox message stays in the debug log.
 */
function thrownLine(error: SetupError | InternalError | ClassifyError, origin?: string): string {
  if (error instanceof InternalError)
    return `internal: ${error.message} - rerun with --debug; if it persists, report it`;
  const detail = error instanceof SetupError ? error.detail : undefined;
  if (detail === undefined) return error.message;
  if (detail.kind === "invalid-rule")
    return detail.present
      ? `invalid rule #${detail.ruleIndex}: invalid "${detail.field}" - see the config example in README`
      : `invalid rule #${detail.ruleIndex}: missing "${detail.field}" - see the config example in README`;
  // The origin label rides ON the message (parenthesized, space-joined), never on a hyphen: the
  // example shape is `unknown rule "x" (--rule) - valid: ...`.
  const segments = [origin !== undefined ? `${error.message} ${origin}` : error.message];
  if (detail.valid.length > 0) {
    const capped = detail.valid.slice(0, VALID_LIST_CAP).join(", ");
    segments.push(`valid: ${capped}${detail.valid.length > VALID_LIST_CAP ? " ..." : ""}`);
  }
  if (detail.kind === "unknown-rule" && detail.suggest !== undefined)
    segments.push(`did you mean: ${detail.suggest}`);
  return segments.join(" - ");
}

/**
 * The CLI-side origin label for an unknown-rule detail: which flag filled the unknown name. The SDK
 * detail carries no flags; the CLI derives the label from its own flag state, mirroring
 * validateRuleSelection's disable-then-only order. Config-origin errors get no label.
 */
function ruleOriginLabel(args: CliArgs, config: ResolvedConfig): string | undefined {
  const known = new Set([...config.rules, ...(config.customRules ?? [])].map((r) => r.name));
  const firstUnknown = (names: readonly string[] | undefined) =>
    names?.find((name) => !known.has(name));
  if (firstUnknown(args.disable) !== undefined) return "(--disable)";
  if (firstUnknown(args.rule) !== undefined) return "(--rule)";
  return undefined;
}

/**
 * The end-of-run stderr notice for run recording: where the requests went and how many — the
 * UNPREFIXED emitter message (the prefix is emit's). Recording is always on for a run() —
 * JINT_RUNS_DIR only moves where run dirs land; the notice always reports, even zero requests (the
 * run may have failed before any classifier call).
 */
export function recordNotice(record: Run): string {
  const summary = runRecord(record);
  const override = summary.override ? " (override: JINT_RUNS_DIR)" : "";
  const cached = summary.cached > 0 ? `, ${summary.cached} answers from the cache` : "";
  return `requests -> ${summary.dir} (${summary.count} calls${cached})${override}`;
}
/**
 * Input resolution precedence: command noun > stdin > config.input > error. A positional path's
 * kind is inferred by shape (exists-as-dir -> dir, else file); piped stdin is DECLARED by a noun,
 * never guessed. Usage errors print and return the usage outcome; the caller maps it to the
 * unusable exit. See runCli for the TTY/fall-through contract this preserves.
 */
type ResolvedInput = {
  stdinStr: { content: string } | undefined;
  lintInput: { input: string | string[]; inputType?: InputKind } | undefined;
  elementScope: FileSelector | undefined;
  pathsContent: string | undefined;
};

/** A usage message, or the resolved part of the input. */
type Resolved<T> = { error: string } | { value: T };

/**
 * The noun this run declares: the FIRST operand when it names a noun and the next operand is
 * exactly '-'. A noun name not followed by '-' still reads as a noun when no path by that name
 * exists, so the payload hint survives. Every other operand is a target.
 */
function declaredNoun(positionals: readonly string[]): keyof typeof NOUNS | undefined {
  const first = positionals[0];
  if (first === undefined || !Object.hasOwn(NOUNS, first)) return undefined;
  if (positionals[1] !== "-" && existsSync(first)) return undefined;
  return first as keyof typeof NOUNS;
}

/** The usage error for a noun's operands (payload missing, wrong, or followed by more), if any. */
function nounUsageError(
  nounName: keyof typeof NOUNS,
  positionals: readonly string[],
): string | undefined {
  const noun = NOUNS[nounName];
  const payload = positionals[1];
  if (payload === undefined) {
    return `jint run ${nounName} expects a payload  - use: jint run ${nounName} ${noun.payload}`;
  }
  if (payload !== noun.payload) {
    const hint = "hint" in noun ? ` (${noun.hint})` : "";
    return `'${payload}' is not a payload  - jint run ${nounName} reads piped stdin: jint run ${nounName} ${noun.payload}, and nothing follows it${hint}`;
  }
  if (positionals.length > 2) {
    return `nothing may follow the payload  - jint run ${nounName} ${noun.payload} is the whole input declaration (one noun per run)`;
  }
  if (process.stdin.isTTY) {
    return `jint run ${nounName} ${noun.payload}: no piped stdin to read (stdin is a terminal)`;
  }
  return undefined;
}

/**
 * A dash-leading positional that is no known flag and no existing path is a mistyped flag (or a
 * flag whose `--` separator the bun runtime consumed): name the token. An existing dash-leading
 * file stays a path, reachable verbatim after `--`. A directory is exactly one path (the walk owns
 * its tree).
 */
function targetUsageError(positionals: readonly string[]): string | undefined {
  for (const positional of positionals) {
    if (positional === "-" || (positional.startsWith("-") && !existsSync(positional))) {
      return dashPositionalError(positional);
    }
  }
  if (positionals.length > 1 && isDirectory(positionals[0]!)) {
    return `a directory is one path  - use: jint run ${positionals[0]}`;
  }
  return undefined;
}

function isDirectory(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}

/** The usage error for malformed or contradictory element selectors, if any. */
function selectorUsageError(selectors: readonly FileSelector[]): string | undefined {
  const pasted = selectors.find((sel) => sel.pastedId === true);
  if (pasted !== undefined) {
    return `element ids are run-scoped and cannot select across runs  - query by file@L, e.g. jint run ${pasted.path.split("#")[0]}@L58`;
  }
  const bad = selectors.find((sel) => sel.badRange !== undefined);
  if (bad !== undefined) {
    return `bad line span "${bad.path}@${bad.badRange}" - use @L<line> or @L<start>-<end>,... with start <= end (see jint --help)`;
  }
  const selected = selectors.filter((sel) => sel.anchor !== undefined || sel.ranges !== undefined);
  if (selected.length > 1) return "one element selector per run  - select from a single file";
  const sel = selected[0];
  if (sel === undefined) return undefined;
  if (selectors.length > 1) {
    return `an element selector selects one file  - classify the others separately: jint run ${sel.path}`;
  }
  if (isDirectory(sel.path)) return `${sel.path} is a directory  - element selectors take files`;
  return undefined;
}

/**
 * File positionals: files may be many. Element selector (path@L<n>): exactly one selected file,
 * judged as one element; a contradiction is a usage error before any input is touched.
 */
function resolveTargets(
  positionals: readonly string[],
): Resolved<Pick<ResolvedInput, "lintInput" | "elementScope">> {
  const error = targetUsageError(positionals);
  if (error !== undefined) return { error };
  const selectors = positionals.map((p) => parseFileSelector(p));
  const selectorError = selectorUsageError(selectors);
  if (selectorError !== undefined) return { error: selectorError };
  const sel = selectors.find((s) => s.anchor !== undefined || s.ranges !== undefined);
  if (sel !== undefined) {
    return { value: { elementScope: sel, lintInput: { input: sel.path } } };
  }
  // shape inference: exists-as-dir -> dir, else file
  const lintInput =
    positionals.length === 1
      ? { input: positionals[0]! }
      : { input: [...positionals], inputType: "file" as const };
  return { value: { elementScope: undefined, lintInput } };
}

/**
 * Undeclared stdin is never read: a pipe may never close (CI, editors, agents), so reading it would
 * hang. A redirected file is checked without reading - a non-empty one is a usage error.
 */
function undeclaredStdinError(): string | undefined {
  if (process.stdin.isTTY) return undefined;
  const stdin = fstatSync(0);
  if (!stdin.isFile() || stdin.size === 0) return undefined;
  return "piped stdin needs a kind  - use: jint run str - (one source snippet) or jint run paths - (a path list: git diff --name-only HEAD~1 | jint run paths -)";
}

/**
 * Input resolution precedence: command noun > stdin > config.input > error. A positional path's
 * kind is inferred by shape (exists-as-dir -> dir, else file); piped stdin is DECLARED by a noun,
 * never guessed. Usage errors print and return the usage outcome; the caller maps it to exit 2. See
 * runCli for the TTY/fall-through contract this preserves.
 */
async function resolveCliInput(
  positionals: readonly string[],
): Promise<{ outcome: "usage" } | ({ outcome: "ok" } & ResolvedInput)> {
  const input: ResolvedInput = {
    stdinStr: undefined,
    lintInput: undefined,
    elementScope: undefined,
    pathsContent: undefined,
  };
  const nounName = declaredNoun(positionals);
  if (nounName !== undefined) {
    const error = nounUsageError(nounName, positionals);
    if (error !== undefined) {
      usageError(error);
      return { outcome: "usage" };
    }
    // The CLI does the read HERE (I/O at the boundary that owns it) and hands lint() the text. A
    // read failure propagates: runCli maps it to the exit code at its boundary.
    if (nounName === "str") input.stdinStr = { content: await Bun.stdin.text() };
    else input.pathsContent = await readStdinList();
  } else if (positionals.length > 0) {
    const targets = resolveTargets(positionals);
    if ("error" in targets) {
      usageError(targets.error);
      return { outcome: "usage" };
    }
    Object.assign(input, targets.value);
  } else {
    const error = undeclaredStdinError();
    if (error !== undefined) {
      usageError(error);
      return { outcome: "usage" };
    }
  }
  return { outcome: "ok", ...input };
}

/** The config capture runs under when no config file exists: no rules, the usual fixtures exclude. */
function structureOnlyConfig(): ResolvedConfig {
  return {
    input: "",
    rules: [],
    customRules: [],
    include: [],
    exclude: ["**/fixtures/**"],
  } as unknown as ResolvedConfig;
}

/**
 * The CLI's ONE config scope, shared by run and capture: --config > discovered jint.config.*,
 * loaded through the SDK loader with the bundled rule catalog (string rule names resolve), so both
 * verbs see the same rules, input, and excludes - and a config that cannot load fails identically
 * through either verb. No config file is an error that lists the rule domains: jint runs nothing
 * the config does not name. Capture classifies nothing, so it needs no rules: with no config file
 * it gets the structure-only config, and a config without rules loads. configPath is the file that
 * ran (absolute), null for the structure-only config.
 */
async function loadCliConfig(
  cliArgs: CliArgs,
  needsRules = true,
): Promise<{
  resolvedConfig: ResolvedConfig;
  configPath: string | null;
}> {
  const foundConfig = cliArgs.config !== undefined ? resolve(cliArgs.config) : findConfigFile();
  if (foundConfig === null && !needsRules) {
    return { resolvedConfig: structureOnlyConfig(), configPath: null };
  }
  if (foundConfig === null) {
    throw new SetupError(
      "CONFIG_NO_RULES",
      `no jint config found - jint runs only the rules a config names; create jint.config.ts (or jint.config.json) or pass --config; ${noRulesAdvice()}`,
    );
  }
  return {
    resolvedConfig: await loadConfig(foundConfig, { catalog, rulesOptional: !needsRules }),
    configPath: foundConfig,
  };
}

/**
 * The config-scope basis for one input path, derived from the config's location: the walk root
 * relative to the config's directory, so the config's scope patterns apply no matter where the walk
 * starts (git parity). Undefined when no config file ran or the input escapes the config's
 * directory. One derivation, two verbs (run and capture) - the mechanism is shared, not repeated.
 */
function configScopeBase(configPath: string | null, input: string): string | undefined {
  if (configPath === null || input.startsWith("/")) return undefined;
  const base = relative(dirname(configPath), resolve(input));
  return base.startsWith("..") ? undefined : base;
}

/** How this run's files were named, for the scope header; undefined when nothing names an input. */
function inputFormOf(
  stdinStr: { content: string } | undefined,
  pathsContent: string | undefined,
  target: string | string[] | undefined,
  unscoped: boolean,
): InputForm | undefined {
  if (stdinStr !== undefined) return { kind: "str" };
  if (pathsContent !== undefined) {
    const count = pathsContent.split("\n").filter((l) => l.trim() !== "").length;
    return { kind: "paths", count, unscoped };
  }
  if (Array.isArray(target)) return { kind: "named", paths: target, unscoped };
  if (target === undefined || target === "") return undefined;
  return existsSync(target) && statSync(target).isDirectory()
    ? { kind: "walk", input: target }
    : { kind: "named", paths: [target], unscoped };
}

/** The first thing runCli learns: the parsed flags and verb, or the exit code of an early answer. */
type Dispatch =
  | { readonly exit: number }
  | { readonly cliArgs: CliArgs; readonly verb: NonNullable<ReturnType<typeof resolveVerb>> };

function dispatch(cliArgv: string[]): Dispatch {
  const parsedCliArgs = parseCliArgs(cliArgv);
  if (parsedCliArgs.outcome === "usage-error") {
    usageError(parsedCliArgs.usageMessage);
    return { exit: EXIT.unusable };
  }
  const cliArgs = parsedCliArgs.cliArgs;

  if (cliArgs.help === true) {
    process.stdout.write(HELP);
    return { exit: EXIT.ok };
  }
  if (cliArgs.version === true) {
    process.stdout.write(`${version}\n`);
    return { exit: EXIT.ok };
  }
  // A mistyped flag must report the token, not a verb complaint, and an existing dash-leading path
  // stays a path: the check runs before the verb, and only on a token no file claims.
  const firstPositional = parsedCliArgs.positionals[0];
  if (
    firstPositional !== undefined &&
    firstPositional.startsWith("-") &&
    !existsSync(firstPositional)
  ) {
    usageError(dashPositionalError(firstPositional));
    return { exit: EXIT.unusable };
  }
  // Verb resolution, exactly one level: the FIRST positional IS the command. No implicit verb -
  // a missing or unknown first positional is a usage error naming the `jint run` form.
  const verb = resolveVerb(parsedCliArgs.positionals);
  if (verb === null) {
    const operands = parsedCliArgs.positionals.join(" ");
    usageError(
      operands === ""
        ? "a verb is required  - use: jint run (input from the discovered config), jint runs list, jint ui serve, jint capture <path>, jint skills export <path> - see jint --help"
        : `'${operands}' is not a verb  - use: jint run ${operands} (verbs: run, ui, runs, capture, skills, docs, rules, relations - see jint --help)`,
    );
    return { exit: EXIT.unusable };
  }
  if (cliArgs.debug === true) setLogLevel("debug");
  // The flat flag set parses whole, for every verb; a flag the verb does not take is a LOUD usage
  // error naming it, never a silent no-op (clig: never ignore what you cannot honor).
  const scopeProblem = verbFlagProblem(verb.name, cliArgs);
  if (scopeProblem !== null) {
    usageError(scopeProblem);
    return { exit: EXIT.unusable };
  }
  return { cliArgs, verb };
}

type CliInput = Extract<Awaited<ReturnType<typeof resolveCliInput>>, { outcome: "ok" }>;

/**
 * --unscoped applies to named files and a path list: a walk is always scoped, piped source has no
 * path.
 */
function unscopedProblem(input: CliInput, config: ResolvedConfig): string | null {
  const form = inputFormOf(
    input.stdinStr,
    input.pathsContent,
    input.lintInput?.input ?? config.input,
    true,
  );
  if (form !== undefined && form.kind !== "str" && form.kind !== "walk") return null;
  return "--unscoped applies to named files and a path list; a directory is walked under the rules scope and piped source has no path - see jint --help";
}

/** Everything a run needs once its flags, config and input have resolved and validated. */
interface RunContext {
  readonly cliArgs: CliArgs;
  readonly resolvedConfig: ResolvedConfig;
  readonly configPath: string | null;
  readonly input: CliInput;
  readonly effective: ReturnType<typeof selectRules>["json"];
  readonly concurrency: number | undefined;
  readonly timeout: number | undefined;
  readonly walkWorkers: number | undefined;
}

/**
 * The lint input, statement-resolved (no conditional spreads): with no flags and no stdin pass NO
 * input key so lint()'s ?? config.input fallback applies ("" would shadow the config - lint() keeps
 * the empty-input backstop). Dir inputs walk with paths prefixed by their location relative to the
 * CONFIG's directory (scopeBase), so the config's scope patterns apply no matter where the walk
 * starts (git parity); walks outside the config dir keep no prefix.
 */
function lintInputOptionsFor(run: RunContext): Record<string, unknown> {
  const { stdinStr, lintInput } = run.input;
  const options: Record<string, unknown> = {};
  if (stdinStr !== undefined) {
    options.str = stdinStr;
    options.language = run.cliArgs.language;
  } else if (lintInput !== undefined) {
    Object.assign(options, lintInput);
  }
  if (lintInput?.input !== undefined && typeof lintInput.input === "string") {
    const base = configScopeBase(run.configPath, lintInput.input);
    if (base !== undefined) options.scopeBase = base;
  }
  return options;
}

/** The rubric and the scope header, before any finding: the context the findings are read in. */
function printRunHeader(run: RunContext): void {
  const { cliArgs, resolvedConfig, input } = run;
  if (cliArgs["no-header"] === true) return;
  printRules(
    run.effective,
    resolvedConfig.customRules?.length ?? 0,
    scopeLines(
      run.configPath,
      { include: resolvedConfig.include, exclude: resolvedConfig.exclude },
      inputFormOf(
        input.stdinStr,
        input.pathsContent,
        input.lintInput?.input ?? resolvedConfig.input,
        cliArgs.unscoped === true,
      ),
    ).concat("this header is printed on every run: --no-header hides it"),
  );
}

/** Write the report: stdout in the format the flags pick. The run record is already finished. */
function emitReport(run: RunContext, lintReport: LintReport): void {
  const { cliArgs } = run;
  // One canonical artifact: renderJson's bytes ARE report.json AND the --json stdout. The
  // default stdout is the raw-line projection of the same report (findings only); totals and
  // run errors stay on stderr. Persistence is NEVER gated on --json — the flag is a stdout
  // format choice (output-architecture design).
  const reportJson = renderJson(lintReport);
  const rendered =
    cliArgs.json === true ? { stdout: reportJson, stderr: "" } : renderLines(lintReport);
  process.stdout.write(rendered.stdout);
  if (rendered.stderr !== "") emitLines(rendered.stderr);
  // --json keeps the report on stdout, but a run-level error (no input of its own, e.g.
  // SCOPE_EMPTY) is never stderr-silent: a reader of the terminal must see the run failed.
  if (cliArgs.json === true) {
    for (const e of lintReport.errors) {
      if (e.input === "") emit({ message: `error ${e.code}: ${e.message}` });
    }
  }
}

/**
 * The element-scoped content echo: resolution map + edge sections, stderr only (stdout stays pure
 * finding data). Failure of the run itself already reported - never double-report.
 */
async function echoContent(run: RunContext, findings: readonly Finding[]): Promise<void> {
  const { elementScope } = run.input;
  if (elementScope === undefined) return;
  const echo = await selectionEcho({ ...elementScope, rules: run.effective }, findings);
  for (const header of echo.headers) emit({ message: header });
  if (echo.body !== "") process.stderr.write(echo.body);
}

async function runLint(run: RunContext): Promise<number> {
  const { cliArgs, resolvedConfig, input } = run;
  const { elementScope, pathsContent } = input;
  const { run: record, report } = await runTransaction({
    config: resolvedConfig,
    configPath: run.configPath,
    ...lintInputOptionsFor(run),
    exclude: cliArgs.exclude,
    cache: cliArgs["no-cache"] === true ? false : undefined,
    unscoped: cliArgs.unscoped === true ? true : undefined,
    disable: cliArgs.disable,
    only: cliArgs.rule,
    log: providerLog,
    concurrency: run.concurrency,
    timeout: run.timeout,
    walkWorkers: run.walkWorkers,
    paths: pathsContent !== undefined ? { content: pathsContent } : undefined,
    element:
      elementScope !== undefined
        ? {
            path: elementScope.path,
            anchor: elementScope.anchor,
            ranges: elementScope.ranges,
          }
        : undefined,
  });
  // The selection echo: WHICH element each selector captured, before the findings read against
  // it. The report carries the same fact as `selected`.
  const selected: readonly SelectedElement[] = report.selected ?? [];
  if (cliArgs.json !== true) printSelection(selected);
  emitReport(run, report);
  await echoContent(run, report.findings);
  const exit = computeExit(report);
  const notice = recordNotice(record);
  if (notice !== "") emit({ message: notice });
  if (report.run?.url !== undefined) emit({ message: `ui -> ${report.run.url}` });
  return exit;
}

/**
 * Resolve and validate everything a run needs before it touches the classifier: the grammar flag,
 * the config, the input, the run knobs, the effective rule set. A problem answers with its exit
 * code, already reported.
 */
async function prepareRun(
  cliArgs: CliArgs,
  operands: Parameters<typeof resolveCliInput>[0],
): Promise<RunContext | { readonly exit: number }> {
  // An unknown grammar is a usage error before any input is touched. It carries the same code and
  // detail as the SDK's unknown-language throws, so both render alike.
  if (cliArgs.language !== undefined && !knownLanguages().includes(cliArgs.language)) {
    throw new SetupError("MISSING_GRAMMAR", `unknown language '${cliArgs.language}'`, {
      detail: { kind: "unknown-language", valid: knownLanguages() },
    });
  }

  // config discovery: TS preferred, JSON fallback; --config overrides discovery - run and
  // capture share this path (capture measures the population run will classify)
  // A config-load error is config-origin: no flag label applies, so it propagates unlabeled.
  const { resolvedConfig, configPath } = await loadCliConfig(cliArgs);

  // Input resolution precedence: command noun > stdin > config.input > error. A positional
  // path's kind is inferred by shape (exists-as-dir -> dir, else file — inference is exactly
  // that); piped stdin is DECLARED by a noun (jint run str - for source, jint run paths - for a path
  // list), never guessed. Undeclared stdin is never read, so config.input flows whatever stdin
  // is. A TTY is never read: a TTY with the payload '-' dies here instead of blocking on the
  // terminal.
  const input = await resolveCliInput(operands);
  if (input.outcome === "usage") return { exit: EXIT.unusable };
  const unscopedError = cliArgs.unscoped === true ? unscopedProblem(input, resolvedConfig) : null;
  if (unscopedError !== null) {
    usageError(unscopedError);
    return { exit: EXIT.unusable };
  }

  // Run knobs: flags override the config; all funnel into the SDK options (thin-client rule).
  const concurrency = numericFlag(cliArgs.concurrency, "--concurrency");
  const timeout = numericFlag(cliArgs.timeout, "--timeout");
  const walkWorkers = numericFlag(cliArgs["walk-workers"], "--walk-workers");
  const knobProblem = checkRunKnobs({ concurrency, timeout, walkWorkers });
  if (knobProblem !== null) {
    usageError(knobProblem + " - see jint --help");
    return { exit: EXIT.unusable };
  }

  // Pre-flight: setup failures surface BEFORE the rubric pre-print - the block names what WILL
  // run, so a run that cannot start prints its error alone (ordering, not volume: the block
  // itself stays deliberate for runs that proceed).
  try {
    validateRuleSelection(
      resolvedConfig.rules,
      resolvedConfig.customRules ?? [],
      cliArgs.disable,
      cliArgs.rule,
    );
  } catch (thrown) {
    // The pre-flight knows which flag filled the names: the emitter labels the origin.
    return { exit: exitForThrown(thrown, ruleOriginLabel(cliArgs, resolvedConfig)) };
  }

  return {
    cliArgs,
    resolvedConfig,
    configPath,
    input,
    // The effective rule set — config rules filtered by --disable/--rule — shared by the stderr
    // pre-print and --dry-run, so the block always names exactly what the run will classify.
    effective: selectRules(resolvedConfig.rules, [], cliArgs.disable, cliArgs.rule).json,
    concurrency,
    timeout,
    walkWorkers,
  };
}

/**
 * --dry-run: everything resolved and validated, the effective rule set printed, and the run stops
 * BEFORE any input walk or classifier call. No requests dir, no record notice — the stdout block is
 * the whole payload (the flag's product, pipe-able). With --json the payload composes: one JSON
 * document on stdout, the banner on stderr (same byte-clean contract as a run's --json).
 */
function printDryRun(run: RunContext): void {
  const customCount = run.resolvedConfig.customRules?.length ?? 0;
  if (run.cliArgs.json === true) printRulesJson(run.effective, customCount);
  else printRulesStdout(run.effective, customCount);
}

async function otherVerb(
  cliArgs: CliArgs,
  verb: { name: string; rest: readonly string[] },
): Promise<number | undefined> {
  if (verb.name === "run") return runSubcommand(cliArgs, verb.rest);
  if (verb.name === "ui") return uiVerb(cliArgs, verb.rest);
  if (verb.name === "runs") return runsVerb(cliArgs, verb.rest);
  if (verb.name === "capture") return captureVerb(cliArgs, verb.rest);
  if (verb.name === "rules") return rulesVerb(cliArgs, verb.rest);
  if (verb.name === "relations") return relationsVerb(cliArgs, verb.rest);
  if (verb.name === "skills") return skillsVerb(verb.rest);
  if (verb.name === "docs") return docsVerb(verb.rest);
  return undefined;
}

/** Print the rubric header, then classify and report: the part of `run` after setup succeeded. */
async function measureRun(run: RunContext): Promise<number> {
  const { cliArgs, resolvedConfig, input, effective } = run;
  try {
    // The rubric lands in the consumer's context BEFORE the findings it interprets:
    // full prose, stderr, never on stdout. Findings carry rule names; this block is the only
    // place their meaning lives in-band (context timing, not artifact embedding — output can
    // be sub-sampled, context cannot). A path input that does not exist fails HERE, so the
    // rubric never prints for a run that cannot start.
    if (typeof input.lintInput?.input === "string" && !existsSync(input.lintInput.input)) {
      throw new SetupError("ENTRYPOINT_NOT_FOUND", `input not found: ${input.lintInput.input}`);
    }
    // Auth pre-flight (the same check lint() makes): with rules to classify and no key
    // anywhere, the run aborts anyway - surface it before the rubric block so the one
    // actionable line is never buried under it.
    if (effective.length + (resolvedConfig.customRules?.length ?? 0) > 0) {
      assertEndpointKey();
    }
    printRunHeader(run);
    return await runLint(run);
  } catch (thrown) {
    return exitForThrown(thrown, ruleOriginLabel(cliArgs, resolvedConfig));
  }
}

export async function runCli(cliArgv: string[]): Promise<number> {
  provideVirtualModules();
  const dispatched = dispatch(cliArgv);
  if ("exit" in dispatched) return dispatched.exit;
  const { cliArgs, verb } = dispatched;
  const other = await otherVerb(cliArgs, verb);
  if (other !== undefined) return other;
  let run: Awaited<ReturnType<typeof prepareRun>>;
  try {
    run = await prepareRun(cliArgs, verb.rest);
  } catch (thrown) {
    return exitForThrown(thrown);
  }
  if ("exit" in run) return run.exit;
  if (cliArgs["dry-run"] === true) {
    printDryRun(run);
    return EXIT.ok;
  }
  return measureRun(run);
}

/**
 * The serve verb's tail: serve the run UI in-process, print the url, hold until SIGINT (close
 * server, exit ok — Ctrl+C is just the viewer leaving). The app opens newest-run-first, so no route
 * string couples the CLI to the UI router. A broken UI setup maps to 2 (usage/config: the
 * invocation itself is broken). JINT_UI_NO_HOLD=1 gates the hold so tests and scripted invocations
 * exercise the verb without pinning a process.
 */
async function serveUiHold(onUiFailure: (thrown: unknown) => number): Promise<number> {
  let ui;
  try {
    ui = await startUi();
  } catch (thrown) {
    return onUiFailure(thrown);
  }
  emit({ message: `ui -> ${ui.url}` });
  if (process.env.JINT_UI_NO_HOLD === "1") {
    ui.close();
    return EXIT.ok;
  }
  // The hold OWNS SIGINT — ownership-transferring: the import.meta.main handler exits 130
  // promptly DURING a run, but once the UI is up Ctrl+C means "close the server, leave
  // cleanly" with the run's exit code, so the earlier handler must not fire.
  process.removeAllListeners("SIGINT");
  await new Promise<void>((resolveHold) => {
    process.once("SIGINT", () => {
      ui.close();
      resolveHold();
    });
  });
  return EXIT.ok;
}

/**
 * The serve verb's UI-failure mapping: no run happened, so a broken UI setup IS the invocation
 * failing (usage/config), not a run error.
 */
const viewerUiFailure = (thrown: unknown): number => {
  usageError(thrown instanceof Error ? thrown.message : String(thrown));
  return EXIT.unusable;
};

function storeHasRuns(): boolean {
  try {
    return readdirSync(runsBase(), { withFileTypes: true }).some(
      (entry) => entry.isDirectory() && !entry.name.endsWith(RUN_PARTIAL_SUFFIX),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      process.emitWarning(new Error("jint: could not read the run store", { cause: error }));
    }
    return false;
  }
}

/**
 * Skills export <path>: write the agent skills that ship with jint into the directory, a thin print
 * of the SDK's exportSkills. `export` is the only skills operand and the path is required.
 */
/** A classification's reading as one short word or number. */
function readingText(answer: unknown): string {
  const a = answer as { type?: string; noul?: number; score?: number; choice?: string };
  if (a.type === "refusal") return "refused";
  if (typeof a.noul === "number") return a.noul.toFixed(2);
  if (typeof a.score === "number") return `score ${a.score.toFixed(2)}`;
  return a.choice ?? "?";
}

type EditRead = { readonly edit: ClassificationEdit } | { readonly problem: string };

async function readEditFromStdin(): Promise<EditRead> {
  let body: unknown;
  try {
    body = JSON.parse(await Bun.stdin.text());
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return { problem: `the edit on stdin is not JSON (${detail})  - e.g. {"instructions": "..."}` };
  }
  const parsed = parseEdit(body);
  return typeof parsed === "string"
    ? { problem: `the edit on stdin: ${parsed}` }
    : { edit: parsed };
}

/** The two operands every reading subcommand takes: the run, and the reading inside it. */
function readingOperands(
  name: keyof typeof READING_SUBCOMMANDS,
  rest: readonly string[],
): { runId: string; classificationId: string; fromStdin: boolean } | number {
  const fromStdin = rest.at(-1) === "-";
  const [runId, classificationId, ...extra] = fromStdin ? rest.slice(0, -1) : rest;
  if (runId === undefined || classificationId === undefined || extra.length > 0) {
    usageError(
      `jint run ${name} takes: ${READING_SUBCOMMANDS[name].operands}  - e.g. ${READING_SUBCOMMANDS[name].example}`,
    );
    return EXIT.unusable;
  }
  return { runId, classificationId, fromStdin };
}

/**
 * A flag a reading subcommand does not take, or null. run admits every unmarked flag, so the words
 * under it check their own list: a flag that parses and does nothing is a failure mode, not a
 * convenience.
 */
export function subcommandFlagProblem(name: string, cliArgs: CliArgs): string | null {
  const admitted = (READING_SUBCOMMANDS as Record<string, { flags?: readonly string[] }>)[name]
    ?.flags;
  for (const key of Object.keys(cliArgs) as (keyof CliArgs & string)[]) {
    if (cliArgs[key] === undefined || GLOBAL_FLAGS.has(key)) continue;
    if (admitted?.includes(key) === true) continue;
    return `--${key} does not apply to run ${name}`;
  }
  return null;
}

/** `run`'s recorded-reading words; undefined leaves the operand to the input nouns. */
async function runSubcommand(
  cliArgs: CliArgs,
  rest: readonly string[],
): Promise<number | undefined> {
  const name = rest[0];
  if (name === undefined || !Object.hasOwn(READING_SUBCOMMANDS, name)) return undefined;
  const reading = readingOperands(name as keyof typeof READING_SUBCOMMANDS, rest.slice(1));
  if (typeof reading === "number") return reading;
  // the rule comes from the reading, so a --rule here would silently filter nothing
  if (cliArgs.rule !== undefined) {
    usageError("a reading's rule comes from its classification id  - drop --rule");
    return EXIT.unusable;
  }
  const refused = subcommandFlagProblem(name, cliArgs);
  if (refused !== null) {
    usageError(refused);
    return EXIT.unusable;
  }
  return name === "reclassify"
    ? reclassifyReading(cliArgs, reading)
    : decomposeReading(cliArgs, reading);
}

/**
 * One store-reading verb's failure shape: an address the store does not hold is the invocation's
 * mistake (usage, exit 2, naming the verb's remedy); anything else is the run's own error and keeps
 * its exit code. One copy, because three verbs read the store by address.
 */
async function storeReading(work: () => Promise<number>, remedy?: string): Promise<number> {
  try {
    return await work();
  } catch (thrown) {
    if (thrown instanceof AddressError && thrown.status < 500) {
      usageError(remedy === undefined ? thrown.message : `${thrown.message}  - ${remedy}`);
      return EXIT.unusable;
    }
    return exitForThrown(thrown);
  }
}

/**
 * `run reclassify`: one recorded reading asked again through the SDK, filed as the agent's. The id
 * names the rule, the input and the element, so nothing is retyped. The edit is the stdin payload
 * behind a trailing `-`; without it the original question is asked again.
 */
async function reclassifyReading(
  cliArgs: CliArgs,
  {
    runId,
    classificationId,
    fromStdin,
  }: { runId: string; classificationId: string; fromStdin: boolean },
): Promise<number> {
  let edit: ClassificationEdit = {};
  if (fromStdin) {
    const read = await readEditFromStdin();
    if ("problem" in read) {
      usageError(read.problem);
      return EXIT.unusable;
    }
    edit = read.edit;
  }
  return storeReading(async () => {
    const filed = await reclassify(runId, { classification: classificationId }, edit, {
      by: "agent",
    });
    process.stdout.write(
      cliArgs.json === true
        ? `${JSON.stringify(filed)}\n`
        : `#${filed.n} ${readingText(filed.answer)}  ${filed.rule} @ ${filed.input}  (run ${runId})\n`,
    );
    return EXIT.ok;
  });
}

/**
 * `run decompose`: derive the parts of the reading's subject, ask the rule's own claim once per
 * part, and rank them. The pointer is the product: a part and where it sits, best first. Nothing is
 * written to the store - the ranking is a reading of a reading, not a new classification.
 */
async function decomposeReading(
  cliArgs: CliArgs,
  { runId, classificationId }: { runId: string; classificationId: string; fromStdin: boolean },
): Promise<number> {
  return storeReading(async () => {
    const decomposition = await decompose(runId, classificationId);
    if (cliArgs.json === true) {
      process.stdout.write(`${JSON.stringify(decomposition)}\n`);
      return EXIT.ok;
    }
    const { candidates } = decomposition;
    const width = Math.min(3, candidates.length);
    process.stdout.write(
      `${decomposition.rule} @ ${decomposition.input}  (run ${runId}, ${candidates.length} parts)\n`,
    );
    for (const candidate of candidates.slice(0, width)) {
      const where =
        candidate.subject === "line"
          ? `L${candidate.span.start}-L${candidate.span.end}`
          : `chars ${candidate.span.start}-${candidate.span.end}`;
      const first = candidate.text.split("\n")[0]!.trim().slice(0, 72);
      process.stdout.write(`${candidate.carries.toFixed(2)}  ${where}  ${first}\n`);
    }
    return EXIT.ok;
  });
}

/**
 * Docs [name]: the docs that ship with jint, a thin print of the SDK's listDocs and readDoc. No
 * name lists them with their descriptions; a name prints that doc's markdown.
 */
function docsVerb(rest: readonly string[]): number {
  const [name, ...extra] = rest;
  if (extra.length > 0) {
    usageError("jint docs takes at most one name  - e.g. jint docs config");
    return EXIT.unusable;
  }
  if (name === undefined) {
    const docs = listDocs();
    const width = Math.max(...docs.map((doc) => doc.name.length));
    for (const doc of docs) process.stdout.write(`${doc.name.padEnd(width)}  ${doc.description}\n`);
    return EXIT.ok;
  }
  const body = readDoc(name);
  if (body === null) {
    usageError(`no doc named ${name}  - jint docs lists them`);
    return EXIT.unusable;
  }
  process.stdout.write(body.endsWith("\n") ? body : `${body}\n`);
  return EXIT.ok;
}

/**
 * `jint rules explain <rule> [path...]`: what the rule asks, composed for the subjects the paths
 * hold. The pre-run block cannot print a composed rule's question, so this verb answers the
 * question a reader has after a finding: what exactly was asked here. It classifies nothing.
 */
async function rulesVerb(cliArgs: CliArgs, rest: readonly string[]): Promise<number> {
  const [action, ruleName, ...paths] = rest;
  if (action !== "explain" || ruleName === undefined) {
    usageError(
      "jint rules takes: explain <rule> [path...]  - e.g. jint rules explain is_greppable src/",
    );
    return EXIT.unusable;
  }
  let resolvedConfig: ResolvedConfig;
  try {
    ({ resolvedConfig } = await loadCliConfig(cliArgs, false));
  } catch (thrown) {
    return exitForThrown(thrown);
  }
  const targets = paths.length > 0 ? paths : [resolvedConfig.input ?? ""];
  try {
    const questions = await explain({
      config: resolvedConfig,
      rule: ruleName,
      paths: targets,
      queries: cliArgs.queries,
      grammar: cliArgs.grammar,
    });
    if (cliArgs.json === true) {
      process.stdout.write(JSON.stringify(questions, null, 2) + "\n");
      return EXIT.ok;
    }
    if (questions.length === 0) {
      emit({
        message: `jint: rule '${ruleName}' measures nothing in ${targets.join(", ")}`,
        kind: "note",
      });
      return EXIT.ok;
    }
    // The subject first, so the question reads as a question about that element, not about all.
    // stdout: the block is the verb's product, like --dry-run's.
    const block: string[] = [];
    for (const question of questions) {
      block.push(`${question.input}  (${question.target}, L${question.line})`);
      block.push(...describeComposition(question.schema).split("\n").slice(1));
      block.push("  asks: " + question.schema.instructions, "");
    }
    process.stdout.write(block.join("\n") + "\n");
    return EXIT.ok;
  } catch (thrown) {
    return exitForThrown(thrown);
  }
}

function skillsVerb(rest: readonly string[]): number {
  const [action, path, ...extra] = rest;
  if (action !== "export" || path === undefined || extra.length > 0) {
    usageError("jint skills takes: export <path>  - e.g. jint skills export .claude/skills");
    return EXIT.unusable;
  }
  try {
    for (const file of exportSkills(path)) process.stdout.write(`${join(path, file)}\n`);
  } catch (error) {
    usageError(`cannot write the skills to ${path}: ${(error as Error).message}`);
    return EXIT.unusable;
  }
  return EXIT.ok;
}

/**
 * The run store's UI, standalone - no classification, no config. `serve` serves it, opened on the
 * store's NEWEST run (the fix loop: measure with `jint run`, then look with `jint ui serve`). Any
 * other positional is a usage error; an empty store fails loud, naming the store.
 */
async function uiVerb(cliArgs: CliArgs, rest: readonly string[]): Promise<number> {
  if (rest.length !== 1 || rest[0] !== "serve") {
    usageError("jint ui takes: serve  - serve opens the store's newest run: jint ui serve");
    return EXIT.unusable;
  }
  if (!storeHasRuns()) {
    usageError(
      `no runs in the store (${runsBase()}) - jint run records one, then jint ui serve opens it`,
    );
    return EXIT.unusable;
  }
  return serveUiHold(viewerUiFailure);
}

/**
 * The run store, read: `list` names the newest runs with the url of each one's view, so a run's
 * address never has to be put together by hand; `show` prints one classification's recorded request
 * - the state the model read - for a run and a classification id.
 */
async function runsVerb(cliArgs: CliArgs, rest: readonly string[]): Promise<number> {
  if (rest.length === 1 && rest[0] === "list") return showRuns(cliArgs);
  if (rest.length === 3 && rest[0] === "show")
    return showClassification(cliArgs, rest[1]!, rest[2]!);
  usageError(
    "jint runs takes: list, or show <run> <classification>  - jint runs list --last 5; jint runs show <run-id> <classification-id>",
  );
  return EXIT.unusable;
}

/**
 * Show: the store's newest runs, newest first, one per line (or a JSON array under --json) with the
 * url of each run's view while `jint ui serve` holds the store. Without a server the runs still
 * list, and stderr says how to open them.
 */
async function showRuns(cliArgs: CliArgs): Promise<number> {
  const last = cliArgs.last === undefined ? 5 : numericFlag(cliArgs.last, "--last");
  if (last === undefined) return EXIT.unusable;
  if (!Number.isInteger(last) || last < 1) {
    usageError(
      `--last must be a whole number of 1 or more, got '${cliArgs.last}' - see jint --help`,
    );
    return EXIT.unusable;
  }
  const runs = await recentRuns(last);
  if (runs.length === 0) {
    usageError(`no runs in the store (${runsBase()}) - jint run records one`);
    return EXIT.unusable;
  }
  if (cliArgs.json === true) {
    process.stdout.write(JSON.stringify(runs, null, 2) + "\n");
  } else {
    for (const run of runs) {
      const config = run.configPath === null ? "default rules" : run.configPath;
      const rules = `${run.ruleCount} rule${run.ruleCount === 1 ? "" : "s"}`;
      process.stdout.write(`${run.id}  ${run.createdAt}  ${rules}  ${config}  ${run.url ?? "-"}\n`);
    }
  }
  if (runs.every((run) => run.url === undefined)) {
    emit({
      message:
        "no UI serves this store - jint ui serve opens it, and then runs list prints each url",
    });
  }
  return EXIT.ok;
}

/**
 * Show one classification: the recorded request names the state the model read, so a finding's rule
 * and input resolve to the bytes behind it. `--json` prints the record whole; text prints the state
 * and the answer as JSON blocks.
 */
async function showClassification(
  cliArgs: CliArgs,
  runId: string,
  classificationId: string,
): Promise<number> {
  return storeReading(async () => {
    const reading = await readClassification(runId, classificationId);
    if (reading === null) {
      usageError(
        `no classification ${classificationId} in run ${runId}  - jint runs list names the runs`,
      );
      return EXIT.unusable;
    }
    const original = await readOriginal(runId, { rule: reading.rule, input: reading.input });
    const record = {
      run: runId,
      classification: { id: classificationId, rule: reading.rule, input: reading.input },
      request: original.request.request ?? null,
      response: original.request.response ?? null,
    };
    if (cliArgs.json === true) {
      process.stdout.write(JSON.stringify(record, null, 2) + "\n");
      return EXIT.ok;
    }
    process.stdout.write(`run    ${runId}\n`);
    process.stdout.write(`rule   ${reading.rule}\n`);
    process.stdout.write(`input  ${reading.input}\n`);
    process.stdout.write(`state\n${JSON.stringify(record.request?.state ?? null, null, 2)}\n`);
    process.stdout.write(`answer\n${JSON.stringify(record.response, null, 2)}\n`);
    return EXIT.ok;
  }, "jint runs list names the runs");
}

/**
 * Capture [<target>] [--queries <file.scm>] [--grammar <dir>] [--rule <name>]: a thin print of the
 * SDK's capture scope - input resolution, grammar routing, extraction; no rules run, no classifier,
 * no stdin (a dash target is run's str noun, not capture's). The CONFIG loads exactly like run's
 * (--config > discovered jint.config.* > the structure-only config), so capture measures the same
 * population a run will classify: no target walks the config's input; a target walks it under the
 * config's still-applicable scoping (rules scope/secretDenylist - an explicit single FILE bypasses
 * excludes, as in run); a config that cannot load fails with run's exact error. --rule previews ONE
 * rule's population: the elements its target and scope globs would measure carry the marker
 * (matches: true in --json, a leading * column in lines); nothing is classified. --exclude unions
 * on top of the config's excludes - run's mechanism, reused. One target, exactly: a directory
 * covers its whole tree. Lines on stdout, one per element; --json prints the element array under
 * the flag-product convention (one JSON document, errors stay on stderr). Setup failures map
 * through exitForThrown (2): the invocation is broken, not the extraction.
 */
async function captureVerb(cliArgs: CliArgs, rest: readonly string[]): Promise<number> {
  if (rest.length > 1) {
    usageError("jint capture takes one target path  - a directory covers its whole tree");
    return EXIT.unusable;
  }
  if (rest[0] === "-") {
    usageError("capture takes files and dirs  - piped stdin is run's str noun: jint run str -");
    return EXIT.unusable;
  }
  if ((cliArgs.rule?.length ?? 0) > 1) {
    usageError(
      "jint capture previews one rule at a time  - pass one --rule name (repeat the command for another rule)",
    );
    return EXIT.unusable;
  }
  const walkWorkers = numericFlag(cliArgs["walk-workers"], "--walk-workers");
  const knobProblem = checkRunKnobs({ walkWorkers });
  if (knobProblem !== null) {
    usageError(knobProblem + " - see jint --help");
    return EXIT.unusable;
  }
  let resolvedConfig: ResolvedConfig;
  let configPath: string | null;
  try {
    ({ resolvedConfig, configPath } = await loadCliConfig(cliArgs, cliArgs.rule !== undefined));
  } catch (thrown) {
    // the same scope, the same message: a config run cannot load, capture cannot either
    return exitForThrown(thrown);
  }
  if (rest.length === 0 && resolvedConfig.input === "") {
    usageError(
      "jint capture expects a target path  - use: jint capture <path> [--queries <file.scm>] [--grammar <dir>], or set input in the config",
    );
    return EXIT.unusable;
  }
  try {
    // a dir's unclaimable files: one onSkip event each, folded here into ONE stderr note (the
    // extension set - lint's sweep-coverage words); stdout stays the one payload document
    const skips: { file: string; extension: string }[] = [];
    const notes: string[] = [];
    const walk = captureStreamFor(resolvedConfig, {
      exclude: cliArgs.exclude,
      rule: cliArgs.rule?.[0],
      scopeBase: rest[0] !== undefined ? configScopeBase(configPath, rest[0]) : undefined,
      onNote: (note) => notes.push(note),
      walkWorkers,
    });
    const elements = walk(
      rest[0],
      cliArgs.queries,
      cliArgs.grammar,
      (skip) => skips.push(skip),
      (summary) => {
        // the input accounting's human mirror, stderr-only (stdout stays the element payload):
        // one line when anything was dropped, a second naming the scope when NOTHING was measured
        for (const line of renderInputSummary(
          summary,
          walkScopes(resolvedConfig.include, resolvedConfig.rules),
        )) {
          emit({ message: line, kind: "note" });
        }
      },
    );
    // --json writes each element as it is walked; the line form needs every element first (its
    // input column and marker column depend on the whole capture)
    if (cliArgs.json === true) await writeStdout(captureJsonChunks(elements));
    else {
      const all: CapturedElement[] = [];
      for await (const file of elements) all.push(...file);
      process.stdout.write(captureLines(all));
    }
    const skipped = [...new Set(skips.map((s) => s.extension))].sort();
    if (skipped.length > 0) {
      emit({
        message: `not parsed (no grammar): ${skipped.join(", ")} - ${COVERAGE_ACTION_MESSAGE}`,
        kind: "note",
      });
    }
    for (const note of notes) emit({ message: note, kind: "note" });
    return EXIT.ok;
  } catch (thrown) {
    return exitForThrown(thrown, ruleOriginLabel(cliArgs, resolvedConfig));
  }
}

/**
 * Ask the language server one question about one place: the three relations a rule may read, for
 * the element jint extracts at a line. The place is a file noun with an anchor (`path@L<n>`, the
 * same selector a run accepts), so the subject is resolved by the same walk that a rule's subjects
 * come from. The session lives for the one answer: askRelations closes it on both paths.
 *
 * Stdout is the verb's product - the answer's rendered text, or the state as JSON. Setup failures
 * map through exitForThrown (2): the invocation is broken, not the answer.
 */
async function relationsVerb(cliArgs: CliArgs, rest: readonly string[]): Promise<number> {
  const [kind, target] = rest;
  if (!isRelationKind(kind) || target === undefined || rest.length !== 2) {
    usageError(
      "jint relations takes: <callers|callees|references> <path>@L<n>  - e.g. jint relations callers src/date.ts@L12",
    );
    return EXIT.unusable;
  }
  const selector = parseFileSelector(target);
  if (selector.pastedId || selector.anchor === undefined || selector.ranges !== undefined) {
    usageError(
      `jint relations takes one anchored place  - write ${selector.path}@L<n>: the line the element starts on`,
    );
    return EXIT.unusable;
  }
  let resolvedConfig: ResolvedConfig;
  let configPath: string | null;
  try {
    ({ resolvedConfig, configPath } = await loadCliConfig(cliArgs, false));
  } catch (thrown) {
    return exitForThrown(thrown);
  }
  const cwd = process.cwd();
  const scopeBase = configScopeBase(configPath, selector.path);
  try {
    const elements: CapturedElement[] = [];
    const walk = captureStreamFor(resolvedConfig, { scopeBase });
    for await (const file of walk(selector.path, cliArgs.queries, cliArgs.grammar)) {
      elements.push(...file);
    }
    const element = innermostContaining(elements, selector.anchor);
    if (element === undefined) {
      emit({
        message: `no element spans ${selector.path}:${selector.anchor}  - jint extracts nothing there`,
        kind: "note",
      });
      return EXIT.unusable;
    }
    const asked = await askRelations({
      kind,
      root: dirname(configPath ?? cwd),
      base: pathBase({ input: selector.path, config: resolvedConfig, scopeBase, configPath }, cwd),
      subject: { path: element.input, name: element.name, span: element.span },
    });
    for (const note of asked.notes) emit({ message: note, kind: "note" });
    if (cliArgs.json === true) {
      process.stdout.write(JSON.stringify(asked.state, null, 2) + "\n");
      return EXIT.ok;
    }
    if (asked.state.status === "complete") process.stdout.write(asked.state.text + "\n");
    return EXIT.ok;
  } catch (thrown) {
    return exitForThrown(thrown);
  }
}

/** The three questions a rule may ask; the verb's own noun is one of them. */
function isRelationKind(value: string | undefined): value is RelationKind {
  return value === "callers" || value === "callees" || value === "references";
}

/** ParseArgs carries number flags as strings; coerce, naming the flag on a bad value. */
function numericFlag(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  if (value.trim() === "") {
    usageError(`${flag} requires a number, got an empty value - see jint --help`);
    return undefined;
  }
  const n = Number(value);
  if (Number.isNaN(n)) {
    usageError(`${flag} must be a number, got '${value}' - see jint --help`);
    return undefined;
  }
  return n;
}

/** A parsed element selector riding a file noun: an anchor line, or a comma list of ranges. */
export interface FileSelector {
  readonly path: string;
  /** @L<n>: the unique element containing the line. */
  readonly anchor?: number;
  /** @L<s>-<e> items: elements FULLY ENCLOSED in each inclusive span. */
  readonly ranges?: readonly { readonly start: number; readonly end: number }[];
  /** Uuid-shaped #id stem: rejected with guidance (ids are run-scoped, never a query surface). */
  readonly pastedId?: boolean;
  /** @L present but unparseable (end < start, non-digits, trailing characters). */
  readonly badRange?: string;
}

const UUID_SOURCE = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

/**
 * Parse the element selector off a file noun: `path` or `path@L<n>`. The suffix is only peeled when
 * it matches its shape (digits after @L), so real paths containing @ stay paths. A uuid- shaped
 * `#id` stem — a finding string pasted from older output — is NOT a selector: element ids are
 * run-scoped internals and cannot select across runs; the caller reports guidance (pastedId). No
 * selector: the token IS the path.
 */
export function parseFileSelector(token: string): FileSelector {
  if (token.match(new RegExp("#" + UUID_SOURCE + "(@L([0-9]+))?$", "i")))
    return { path: token, pastedId: true };
  const atLine = token.indexOf("@L");
  if (atLine !== -1) {
    const stem = token.slice(0, atLine);
    const items = token
      .slice(atLine + 1)
      .split(",")
      .map((item) => item.trim().replace(/^@/, ""));
    const ranges: { start: number; end: number }[] = [];
    let anchor: number | undefined;
    for (const item of items) {
      const single = item.match(/^L([0-9]+)$/);
      if (single) {
        const n = Number(single[1]);
        // an anchor list is nonsense (containment is unique); one anchor OR ranges
        if (items.length === 1) anchor = n;
        else ranges.push({ start: n, end: n });
        continue;
      }
      const spread = item.match(/^L([0-9]+)-L?([0-9]+)$/);
      if (spread) {
        const start = Number(spread[1]);
        const end = Number(spread[2]);
        if (start <= end) {
          ranges.push({ start, end });
          continue;
        }
      }
      return { path: stem, badRange: item };
    }
    if (anchor !== undefined) return { path: stem, anchor };
    if (ranges.length > 0) return { path: stem, ranges };
    return { path: stem, badRange: token.slice(atLine + 2) };
  }
  return { path: token };
}

/** ParseCliArgs result: validated modifier flags plus raw positionals, or a usage message. */
type CliArgsParse =
  | { outcome: "parsed"; cliArgs: CliArgs; positionals: string[] }
  | { outcome: "usage-error"; usageMessage: string };

/**
 * Modifier flags jint still knows — DERIVED from FLAGS (names and single-char aliases). Anything
 * dash-leading outside this set is a PATH (dash-path), not a flag: `--` ends flag parsing, and the
 * runtime strips it from argv before we see it. An unknown dash-token reaches dispatch as a
 * positional and dies as ONE consistent usage error naming the token — no per-flag special cases.
 */
export const KNOWN_FLAGS: ReadonlySet<string> = new Set([
  ...Object.keys(FLAGS),
  ...Object.values(FLAGS).flatMap((flag) => ("aliases" in flag ? [...flag.aliases] : [])),
]);

function isFlagToken(token: string): boolean {
  if (!token.startsWith("-") || token === "-") return false;
  return KNOWN_FLAGS.has(token.split("=")[0]!);
}

export const VALUED_FLAGS: ReadonlySet<string> = new Set(
  Object.entries(FLAGS)
    .filter(([, flag]) => flag.type !== "boolean")
    .map(([name]) => name),
);

/**
 * Split raw argv into modifier-flag tokens (for parseArgs) and positionals (for dispatch). `--`
 * ends flag parsing: everything after it is positional, verbatim (dash-paths). Flags may appear
 * before or after positionals (jint run --json src/ == jint run src/ --json). A noun's next token
 * rides with it as the payload positional, so dispatch — not this scan — enforces the payload rule
 * ('-', nothing else); flag scanning resumes after the payload.
 */
export function splitArgv(argv: string[]): { flagArgs: string[]; positionals: string[] } {
  const flagArgs: string[] = [];
  const positionals: string[] = [];
  let i = 0;
  while (i < argv.length) {
    const token = argv[i]!;
    if (token === "--") {
      // everything after -- is positional, verbatim
      for (i = i + 1; i < argv.length; i++) positionals.push(argv[i]!);
      return { flagArgs, positionals };
    }
    if (!isFlagToken(token)) break;
    flagArgs.push(token);
    i++;
    if (VALUED_FLAGS.has(token) && i < argv.length) flagArgs.push(argv[i++]!);
  }
  if (i < argv.length) {
    const first = argv[i]!;
    positionals.push(first);
    i++;
    if (Object.hasOwn(NOUNS, first) && i < argv.length) {
      // the noun's payload rides as the next positional; dispatch enforces the '-' rule on it
      positionals.push(argv[i]!);
      i++;
    }
  }
  while (i < argv.length) {
    const token = argv[i]!;
    if (token === "--") {
      for (i = i + 1; i < argv.length; i++) positionals.push(argv[i]!);
      return { flagArgs, positionals };
    }
    if (isFlagToken(token)) {
      flagArgs.push(token);
      i++;
      if (VALUED_FLAGS.has(token) && i < argv.length) flagArgs.push(argv[i++]!);
    } else {
      positionals.push(token);
      i++;
    }
  }
  return { flagArgs, positionals };
}

export function parseCliArgs(cliArgv: string[]): CliArgsParse {
  const { flagArgs, positionals } = splitArgv(cliArgv);
  let values: Record<string, unknown>;
  try {
    values = parseArgs({ args: flagArgs, options: PARSE_ARGS_OPTIONS, strict: true }).values;
  } catch (thrown) {
    const parseFailureDetail = thrown instanceof Error ? thrown.message : String(thrown);
    return { outcome: "usage-error", usageMessage: `${parseFailureDetail} - see jint --help` };
  }
  if (!TypeBoxValue.Check(CLI_ARGS_SCHEMA, values)) {
    const validationMessages = [...TypeBoxValue.Errors(CLI_ARGS_SCHEMA, values)]
      .map((validationIssue) => `${validationIssue.path} ${validationIssue.message}`)
      .join("; ");
    return {
      outcome: "usage-error",
      usageMessage: `invalid arguments: ${validationMessages} - see jint --help`,
    };
  }
  return { outcome: "parsed", cliArgs: values as unknown as CliArgs, positionals };
}

/**
 * Exit invariant: error-severity findings -> 1, the verdict. A run-level SCOPE_EMPTY or a run that
 * classified nothing -> 2 (nothing useful ran). Per-subject ClassifyErrors (provider, network,
 * auth, timeout) are streamed and printed on stderr, and any of them -> 3: a subject the linter
 * could not classify means the run is partial, and CI must never pass a half-classified input.
 */
export function computeExit(lintReport: LintReport): number {
  if (lintReport.findings.some((finding) => finding.severity === "error")) return EXIT.findings;
  if (lintReport.errors.some((error) => error.code === "SCOPE_EMPTY")) return EXIT.unusable;
  if (lintReport.errors.length > 0) return EXIT.incomplete;
  if (lintReport.classifications.length === 0) return EXIT.unusable;
  return EXIT.ok;
}

/** The list size ceiling for one declared stdin read (jint run paths -). */
const MAX_LIST_BYTES = 16 * 1024 * 1024;

/**
 * The stdin read behind `jint run paths -` — the CLI's half of the noun: bytes are capped, must
 * decode as UTF-8, and must contain no NUL (binary, or git -z output, is not a line-separated
 * list). LIST_UNREADABLE fails loud here instead of degrading into mystery "not found in the walk"
 * notes: a list is never sniffed, so garbage cannot pass as paths.
 */
async function readStdinList(): Promise<string> {
  const bytes = new Uint8Array(await Bun.stdin.arrayBuffer());
  if (bytes.byteLength > MAX_LIST_BYTES) {
    throw new SetupError(
      "ENTRYPOINT_UNREADABLE",
      `path list exceeds the ${MAX_LIST_BYTES} byte cap: ${bytes.byteLength} bytes`,
    );
  }
  if (bytes.includes(0)) {
    throw new SetupError(
      "LIST_UNREADABLE",
      "path list entries must be line-separated paths; NUL-separated input (git -z) is not a list",
    );
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new SetupError(
      "LIST_UNREADABLE",
      `path list is not UTF-8 text (${bytes.byteLength} bytes) - binary input is not a path list (a list is one path per line)`,
      { cause },
    );
  }
}

/**
 * Boundary mapping, exactly once and TYPE-driven: SetupError and InternalError -> 2 (nothing useful
 * ran), an escaped ClassifyError -> 3 (the run could not finish). An unknown-shaped throw wraps
 * into InternalError - the bug bucket. Detail renders through the emitter (message leads, code
 * trails); the structured debug log keeps the raw message. Exported for the emitter-shape tests.
 */
export function exitForThrown(thrown: unknown, origin?: string): number {
  const error =
    thrown instanceof SetupError ||
    thrown instanceof InternalError ||
    thrown instanceof ClassifyError
      ? thrown
      : new InternalError(thrown instanceof Error ? thrown.message : String(thrown), {
          cause: thrown,
        });
  log("error", error.message, { errorCode: error.code, cause: error.cause });
  emit({ message: thrownLine(error, origin), code: error.code, kind: "error" });
  if (error instanceof SetupError || error instanceof InternalError) return EXIT.unusable;
  return EXIT.incomplete;
}

if (import.meta.main) {
  // EPIPE (from `| head`) exits cleanly, no stack trace; SIGINT exits non-zero, promptly.
  process.stdout.on("error", (writeError: NodeJS.ErrnoException) => {
    if (writeError.code === "EPIPE") process.exit(EXIT.ok);
    throw writeError;
  });
  process.on("SIGINT", () => process.exit(EXIT.interrupted));
  process.exitCode = await runCli(process.argv.slice(2));
  // a walk worker stuck in a wasm loop ignores terminate and keeps the process alive
  if (abandonedWalkWorkers() > 0) process.exit(process.exitCode);
}
