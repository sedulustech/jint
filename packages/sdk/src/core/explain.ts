/**
 * Explain: what a rule asks, for the subjects one path holds. A composed rule's question exists
 * only per subject, so this module composes it the way a run does - same element, same text, same
 * resolver - and hands the schema back for printing. It sends nothing to a classifier and writes no
 * record.
 */

import { captureFor } from "./grammars/capture.ts";
import { fileElement } from "./grammars/walk.ts";
import { normalizeQuestion } from "./provider/protocol.ts";
import { composeRule } from "./rules/spec.ts";
import { SetupError, type Rule } from "./types.ts";
import type { ResolvedConfig } from "../config/load.ts";
import type { RuleSchema } from "@jint/contract";

/** One subject's question: the composition, and what it was composed from. */
export interface ExplainedQuestion {
  readonly rule: string;
  /** The path, or `<path>#<label>` for an element. */
  readonly input: string;
  /** The element kind the question names, or `file` for a whole-file rule. */
  readonly target: string;
  /** The element's first line; 1 for a whole file. */
  readonly line: number;
  /** The composed schema: instructions, criteria and handle, exactly as a call would send them. */
  readonly schema: RuleSchema;
}

export interface ExplainOptions {
  readonly config: ResolvedConfig;
  readonly rule: string;
  /** Named files: one entry per file for a files target, one per matching element otherwise. */
  readonly paths: readonly string[];
  /** A custom queries.scm, as capture takes one: the grammar's own extraction. */
  readonly queries?: string;
  /** A custom grammar directory, as capture takes one. */
  readonly grammar?: string;
}

/**
 * The question as the request carries it: the classifier trims the text before any adapter sees it,
 * so the printed question equals the one the model reads, not the one the function returned.
 */
function sent(schema: RuleSchema): RuleSchema {
  return normalizeQuestion(schema as never) as never;
}

function ruleNamed(config: ResolvedConfig, name: string): Rule {
  const declared = config.rules.find((rule) => rule.name === name);
  if (declared !== undefined) return declared;
  const custom = config.customRules?.find((rule) => rule.name === name);
  if (custom !== undefined) {
    throw new SetupError(
      "CONFIG_INVALID",
      `rule '${name}' is a callback rule: it builds its question in code, so nothing here can print it`,
    );
  }
  const known = [...config.rules, ...(config.customRules ?? [])].map((rule) => rule.name).sort();
  throw new SetupError(
    "CONFIG_INVALID",
    `unknown rule '${name}' - this config declares ${known.length === 0 ? "no rules" : known.join(", ")}`,
  );
}

/**
 * Compose one rule for every subject the paths hold. A rule's target decides what counts as a
 * subject: `files` judges the file itself, every other target judges the elements it names.
 */
export async function explain(options: ExplainOptions): Promise<ExplainedQuestion[]> {
  const rule = ruleNamed(options.config, options.rule);
  const targets = Array.isArray(rule.target) ? rule.target : [rule.target];
  const judged: ExplainedQuestion[] = [];
  const captureConfigured = captureFor(options.config, { rule: rule.name });
  for (const path of options.paths) {
    // A target list may name files and elements: each side contributes its own subjects.
    if (targets.includes("files")) {
      const content = await Bun.file(path).text();
      const context = { path, content, elements: [] };
      const composed = composeRule(rule, fileElement(path, content), content, context, path).schema;
      judged.push({
        rule: rule.name,
        input: path,
        target: "file",
        line: 1,
        schema: sent(composed),
      });
    }
    const elementTargets = targets.filter((target) => target !== "files");
    if (elementTargets.length === 0) continue;
    // captureFor applies the rule's own target and scope, the same selection a run makes.
    const elements = await captureConfigured(path, options.queries, options.grammar);
    const fileContent = await Bun.file(path).text();
    const context = {
      path,
      content: fileContent,
      elements: elements.map((element) => ({
        kind: element.kind,
        span: element.span,
        content: element.text,
      })),
    };
    for (const element of elements) {
      if (element.matches !== true) continue;
      const input = `${element.input}#${element.label}`;
      const composed = composeRule(rule, element, element.text, context, input).schema;
      judged.push({
        rule: rule.name,
        input,
        target: element.kind,
        line: element.span.start.line,
        schema: sent(composed),
      });
    }
  }
  return judged;
}
