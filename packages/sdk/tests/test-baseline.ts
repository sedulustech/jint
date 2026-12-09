import { allRules as allSpecs } from "@jint/rules";
import { compileConfigRule } from "../src/config/load.ts";
import type { Rule } from "../src/core/types.ts";

/**
 * The compiled rule catalog for tests: the specs compiled through the public seam, exactly as the
 * CLI's baseline compiles them. Test-time only — the sdk source itself knows no rules.
 */
export const catalog: Record<string, Rule> = Object.fromEntries(
  allSpecs.map((spec) => {
    const rule = compileConfigRule(spec as never, "@jint/rules");
    return [rule.name, rule];
  }),
);

/** A config carrying every catalog rule - the shape a config naming all rules resolves to. */
export function catalogConfig() {
  return {
    input: "",
    rules: Object.values(catalog),
    customRules: [],
    exclude: ["**/fixtures/**"],
  };
}
