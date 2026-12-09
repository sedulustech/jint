import type { Rule } from "../types.ts";
/**
 * DescribeRules — full-prose render of the active rule set for the agent's context.
 *
 * Printed to stderr BEFORE classification so the rubric is in the consumer's context when the
 * findings arrive. Findings carry rule names; this block is the only place their meaning lives
 * in-band. Full prose by design: the failure mode is missing criteria, not long criteria. No
 * summary, no truncation, no "..." — each rule is complete and self-contained.
 */
import type { HandlerData, RuleSchema } from "@jint/contract";

function opText(c: { greater_than?: number; less_than?: number }): string {
  if (c.greater_than !== undefined) return "> " + c.greater_than;
  if (c.less_than !== undefined) return "< " + c.less_than;
  return "?";
}

/** The single-line threshold summary of one rule's handle data. */
function describeHandleTiers(tiers: HandlerData | undefined): string {
  if (tiers === undefined) return "no handle (classification only)";
  if ("map" in tiers) {
    // a score level is a bare level, or a tier with its own message: render both, as the choice map
    const summary =
      "level map: " + tiers.map.map((t) => (typeof t === "string" ? t : t.level)).join(" / ");
    const messages = tiers.map.flatMap((t) =>
      typeof t !== "string" && t.message !== undefined ? [t.message] : [],
    );
    return messages.length > 0
      ? summary + " · " + messages.map((m) => '"' + m + '"').join(" · ")
      : summary;
  }
  if ("choices" in tiers) {
    // one tier per option label: the levels inline, the messages after them
    const labels = Object.entries(tiers.choices);
    const undecided =
      tiers.undecided !== undefined
        ? " / undecided margin < " + tiers.undecided.margin + " " + tiers.undecided.level
        : "";
    const summary =
      "choice map: " +
      labels.map(([label, t]) => label + " " + (typeof t === "string" ? t : t.level)).join(" / ") +
      undecided;
    const messages = [
      ...labels.map(([, t]) => t),
      ...(tiers.undecided ? [tiers.undecided] : []),
    ].flatMap((t) => (typeof t !== "string" && t.message !== undefined ? [t.message] : []));
    return messages.length > 0
      ? summary + " · " + messages.map((m) => '"' + m + '"').join(" · ")
      : summary;
  }
  const parts: string[] = [];
  if (tiers.warn !== undefined) parts.push("warn " + opText(tiers.warn));
  if (tiers.error !== undefined) parts.push("error " + opText(tiers.error));
  if (tiers.silent_band !== undefined) parts.push("silent [" + tiers.silent_band.join(", ") + "]");
  const summary = parts.join(" · ");
  // a tier message is author guidance for the finding consumer, not a threshold -
  // it renders beneath the thresholds it fires on, quoted
  const messages = [tiers.warn?.message, tiers.error?.message].filter(
    (m): m is string => typeof m === "string",
  );
  return messages.length > 0
    ? summary + " · " + messages.map((m) => '"' + m + '"').join(" · ")
    : summary;
}

/**
 * One declared rule's block: where it measures, its tiers, and both sides of its boundary. The
 * question is absent by design - a composed rule has one per subject, and this block precedes any
 * subject.
 */
export function describeComposition(schema: RuleSchema): string {
  const lines: string[] = [];
  lines.push(schema.name + "  [" + schema.target + "]");
  lines.push("  " + describeHandleTiers(schema.handle));
  lines.push(...criteriaLines(schema));
  return lines.join("\n");
}

function criteriaLines(schema: RuleSchema): string[] {
  const lines: string[] = [];
  if ("criteria" in schema) {
    const c = schema.criteria;
    if ("true" in c && "false" in c) {
      lines.push("  1  " + c.true);
      lines.push("  0  " + c.false);
    } else if (Array.isArray(c)) {
      c.forEach((level, i) => lines.push("  " + i + "  " + level));
    } else {
      for (const [label, meaning] of Object.entries(c)) lines.push("  " + label + "  " + meaning);
    }
  }
  return lines;
}

export function describeRule(rule: Rule): string {
  const lines: string[] = [];
  lines.push(
    rule.name + "  [" + (Array.isArray(rule.target) ? rule.target.join(",") : rule.target) + "]",
  );
  lines.push("  " + describeHandleTiers(rule.schema?.handle));
  const schema = rule.schema;
  if (schema !== undefined && "criteria" in schema) {
    const c = schema.criteria;
    if ("true" in c && "false" in c) {
      lines.push("  1  " + c.true);
      lines.push("  0  " + c.false);
    } else if (Array.isArray(c)) {
      c.forEach((level, i) => lines.push("  " + i + "  " + level));
    } else {
      for (const [label, meaning] of Object.entries(c)) lines.push("  " + label + "  " + meaning);
    }
  }
  return lines.join("\n");
}

/**
 * The full pre-classification block: one empty-line-separated rule per entry. Deterministic order
 * (rules arrive in config/default order). Ends with a blank line.
 */
export function describeRules(rules: readonly Rule[]): string {
  return rules.map(describeRule).join("\n\n") + "\n";
}
