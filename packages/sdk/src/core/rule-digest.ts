import type { CustomRule } from "./rules/custom/schema.ts";
import type { Rule } from "./types.ts";
import type { RuleDigest } from "@jint/contract";

export function ruleDigest(rule: Rule | CustomRule): RuleDigest {
  // A composed rule's fields are built from the element measured, so no single text, criteria or
  // tier describes it. The config source is the provenance, as for a custom rule.
  const schema = "schema" in rule ? rule.schema : undefined;
  if (schema === undefined) return { name: rule.name, criteria: null, handle: null };
  return {
    name: rule.name,
    instructions: schema.instructions,
    criteria: ("criteria" in schema ? schema.criteria : undefined) ?? null,
    handle: schema.handle ?? null,
  };
}
