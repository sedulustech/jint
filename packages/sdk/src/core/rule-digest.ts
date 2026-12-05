import type { CustomRule } from "./rules/custom/schema.ts";
import type { Rule } from "./types.ts";
import type { RuleDigest } from "@jint/contract";

export function ruleDigest(rule: Rule | CustomRule): RuleDigest {
  // A composed rule's fields are built from the element measured, so no single text, criteria or
  // tier describes it. The config source is the provenance, as for a custom rule.
  if ("resolve" in rule && rule.resolve !== undefined) {
    return { name: rule.name, criteria: null, handle: null };
  }
  return {
    name: rule.name,
    instructions: "instructions" in rule ? rule.instructions : undefined,
    criteria: ("criteria" in rule ? rule.criteria : undefined) ?? null,
    handle: ("handleData" in rule ? rule.handleData : undefined) ?? null,
  };
}
