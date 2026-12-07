/**
 * DescribeRules — full-prose render of the active rule set for the agent's context.
 *
 * Printed to stderr BEFORE classification so the rubric is in the consumer's context when the
 * findings arrive. Findings carry rule names; this block is the only place their meaning lives
 * in-band. Full prose by design: the failure mode is missing criteria, not long criteria. No
 * summary, no truncation, no "..." — each rule is complete and self-contained.
 */
import type { Rule } from "../types.ts";

function opText(c: { greater_than?: number; less_than?: number }): string {
  if (c.greater_than !== undefined) return "> " + c.greater_than;
  if (c.less_than !== undefined) return "< " + c.less_than;
  return "?";
}

/** The single-line threshold summary of one rule's handle data. */
function handleLine(h: import("@jint/contract").HandlerData | undefined): string {
  if (h === undefined) return "no handle (classification only)";
  if ("map" in h) {
    // a score level is a bare level, or a tier with its own message: render both, as the choice map
    const line =
      "level map: " + h.map.map((t) => (typeof t === "string" ? t : t.level)).join(" / ");
    const messages = h.map.flatMap((t) =>
      typeof t !== "string" && t.message !== undefined ? [t.message] : [],
    );
    return messages.length > 0
      ? line + " · " + messages.map((m) => '"' + m + '"').join(" · ")
      : line;
  }
  if ("choices" in h) {
    // one tier per option label: the levels inline, the messages after them
    const entries = Object.entries(h.choices);
    const undecided =
      h.undecided !== undefined
        ? " / undecided margin < " + h.undecided.margin + " " + h.undecided.level
        : "";
    const line =
      "choice map: " +
      entries.map(([label, t]) => label + " " + (typeof t === "string" ? t : t.level)).join(" / ") +
      undecided;
    const messages = [...entries.map(([, t]) => t), ...(h.undecided ? [h.undecided] : [])].flatMap(
      (t) => (typeof t !== "string" && t.message !== undefined ? [t.message] : []),
    );
    return messages.length > 0
      ? line + " · " + messages.map((m) => '"' + m + '"').join(" · ")
      : line;
  }
  const parts: string[] = [];
  if (h.warn !== undefined) parts.push("warn " + opText(h.warn));
  if (h.error !== undefined) parts.push("error " + opText(h.error));
  if (h.silent_band !== undefined) parts.push("silent [" + h.silent_band.join(", ") + "]");
  const line = parts.join(" · ");
  // a tier message is author guidance for the finding consumer, not a threshold -
  // it renders beneath the thresholds it fires on, quoted
  const messages = [h.warn?.message, h.error?.message].filter(
    (m): m is string => typeof m === "string",
  );
  return messages.length > 0 ? line + " · " + messages.map((m) => '"' + m + '"').join(" · ") : line;
}

/**
 * One declared rule's block: where it measures, its tiers, and both sides of its boundary. The
 * question is absent by design - a composed rule has one per subject, and this block precedes any
 * subject.
 */
export function describeComposition(schema: import("@jint/contract").RuleSchema): string {
  const lines: string[] = [];
  lines.push(schema.name + "  [" + schema.target + "]");
  lines.push("  " + handleLine(schema.handle));
  lines.push(...criteriaLines(schema));
  return lines.join("\n");
}

function criteriaLines(schema: import("@jint/contract").RuleSchema): string[] {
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
  lines.push("  " + handleLine(rule.schema?.handle));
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
