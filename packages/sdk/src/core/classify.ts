/**
 * Classify — the one-shot, one-state classification scope (SDK surface, design §2): call jint with
 * ANY str and ANY rules, get classifications. No files, no config.
 *
 * The state IS the thing judged: the whole source is one subject, and the REGRESSION BAN holds here
 * exactly as in classifyFile — the array/matrix state (many elements x many questions in one call)
 * is forbidden, because the provider answers every question from the file's average, not the
 * element. One element per call, that element's rules batched inside the call.
 *
 * This is the CLASSIFICATION-ONLY lane: handles are never applied here. Interpretation —
 * thresholds, severities, findings — is lint's job (design §4.5); classify() returns raw readings
 * and in-band ClassifyErrors, and never throws for per-subject failures.
 *
 * Shares classifyFile's single code path: question construction, inventory derivation via
 * decompose, and per-element fan-out are the same code lint runs — nothing duplicated here.
 */

import { knownLanguages, languageOf, EMBEDDED } from "./grammars/walk.ts";
import { createClassifier } from "./provider/client.ts";
import {
  checkRunKnobs,
  DEFAULT_CONCURRENCY,
  DEFAULT_TIMEOUT,
  withLimit,
  withTimeout,
} from "./provider/pacer.ts";
import {
  classifiedState,
  classifyFile,
  type ClassifyFileOptionsDraft,
  type ClassifyResult,
  type OversizedElement,
} from "./rules/classify.ts";
import {
  SetupError,
  ClassifyError,
  type Classifier,
  type Classification,
  type Rule,
  type Subject,
} from "./types.ts";
import type { Inventory } from "./grammars/walk.ts";

/** Options for the one-shot classify scope. */
export interface ClassifyOptions {
  /** Identity + grammar detection; default "input". */
  readonly path?: string;
  /** Explicit tree-sitter grammar (e.g. "typescript") for extensionless sources. */
  readonly language?: string;
  /** Swappable classifier; defaults to the configured provider's adapter. */
  readonly classifier?: Classifier;
  /** Cap on in-flight per-element classifier calls (default 16, the shared run-wide ceiling). */
  readonly concurrency?: number;
  /** Per-call timeout in seconds (default 30): a hung call becomes PROVIDER_TIMEOUT. */
  readonly timeout?: number;
  /** The model's input window in tokens (config key of the same name); unset = fixed backstop. */
  readonly maxInputTokens?: number;
  /** Characters of request JSON per token for that sizing (default 4). */
  readonly charsPerToken?: number;
}

/** The raw outcome of one classify() call: readings and per-subject errors, never handles. */
export interface ClassifyOutcome {
  readonly classifications: Classification[];
  readonly errors: ClassifyError[];
  /** The derived inventory, when the source parsed into elements; absent otherwise. */
  readonly inventory?: Inventory;
  /** Elements skipped as oversized (over the size backstop): never judged; each named in-band. */
  readonly oversized: readonly OversizedElement[];
}

export async function classify(
  str: string,
  rules: readonly Rule[],
  options: ClassifyOptions = {},
): Promise<ClassifyOutcome> {
  if (str === "") {
    throw new SetupError("CONFIG_INVALID", "classify: str must be a non-empty string");
  }
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const timeout = options.timeout ?? DEFAULT_TIMEOUT;
  const knobProblem = checkRunKnobs({ concurrency, timeout });
  if (knobProblem !== null) throw new SetupError("CONFIG_INVALID", knobProblem);
  const path = options.path ?? "input";
  const registry = EMBEDDED;
  if (
    options.language === undefined &&
    languageOf(registry, path) === null &&
    rules.some(
      (rule) => !(Array.isArray(rule.target) ? rule.target : [rule.target]).includes("files"),
    )
  ) {
    throw new SetupError(
      "MISSING_GRAMMAR",
      "cannot infer a grammar for the given source - declare it with the language option",
      { detail: { kind: "unknown-language", valid: knownLanguages(registry) } },
    );
  }
  const subject: Subject = {
    source: "file",
    state: classifiedState({ path, content: str }),
  };
  const fileOptions: ClassifyFileOptionsDraft = { language: options.language, registry };
  if (options.maxInputTokens !== undefined) fileOptions.maxInputTokens = options.maxInputTokens;
  if (options.charsPerToken !== undefined) fileOptions.charsPerToken = options.charsPerToken;
  const result = await classifyFile(
    subject,
    rules,
    withLimit(
      withTimeout(options.classifier ?? createClassifier({ timeout }), timeout),
      concurrency,
    ),
    () => false,
    fileOptions,
  );
  return outcomeOf(result);
}

/** A classify result as the caller reads it: readings, errors, and the inventory when one exists. */
function outcomeOf(result: ClassifyResult): ClassifyOutcome {
  const classifications: Classification[] = [];
  const errors: ClassifyError[] = [];
  for (const { event, element } of result.events) {
    if (event instanceof ClassifyError) errors.push(event);
    else classifications.push({ ...event, element });
  }
  return {
    classifications,
    errors,
    oversized: result.oversized,
    inventory: result.inventory,
  };
}
