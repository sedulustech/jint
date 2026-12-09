import { describe, test, expect } from "bun:test";
import { allRules as ruleSchemas } from "@jint/rules";
import { handleOf } from "../../../../../tests/helpers/rule.ts";
import { compileConfigRule } from "../../config/load.ts";
import type { Rule } from "../types.ts";

/** The compiled catalog: the schemas compiled through the sdk's public seam, as the CLI does. */
const catalog: Record<string, Rule> = Object.fromEntries(
  ruleSchemas.map((schema) => {
    const rule = compileConfigRule(schema as never, "@jint/rules");
    return [rule.name, rule];
  }),
);

/** The severity a rule's handler returns for a value (null = silent). */
/** A choice rule tiers one option, so the sweep names the option its criteria declare first. */
const sev = (rule: Rule | undefined, v: number): string | null => {
  if (rule === undefined) return null;
  const schema = rule.schema;
  const choice = schema?.kind === "choice" ? Object.keys(schema.criteria)[0] : undefined;
  return handleOf(rule)({ value: v, choice })?.severity ?? null;
};

describe("handles the corpus gates cannot see", () => {
  test("score-map order: the top level stays error, not re-tiered to pass", () => {
    expect(sev(catalog.is_cognitively_complex, 1.7)).toBe("error");
    expect(sev(catalog.is_cognitively_complex, 1.2)).toBe("warn");
    expect(sev(catalog.is_cognitively_complex, 0.4)).toBeNull();
  });

  test("has_filename_mismatch: issue-006 gap (TS healthy 0.36, Go defective 0.60)", () => {
    expect(sev(catalog.has_filename_mismatch, 0.36)).toBeNull();
    expect(sev(catalog.has_filename_mismatch, 0.6)).toBe("warn");
    expect(sev(catalog.has_filename_mismatch, 0.94)).toBe("error");
  });

  test("is_greppable: the healthy band's top stays silent", () => {
    expect(sev(catalog.is_greppable, 0.8)).toBeNull();
  });
});

describe("default handles: polarity", () => {
  test("every rule fires on exactly one side; handles are the only thresholds", () => {
    // A rule fires on one pole only: a tier that reached both ends would invert its claim.
    for (const rule of Object.values(catalog)) {
      const firesLow = sev(rule, 0.05) !== null;
      const firesHigh = sev(rule, 0.95) !== null;
      expect(firesLow && firesHigh).toBe(false);
    }
  });

  test("handles return only error|warn|null", () => {
    const sampleValues = [0, 0.25, 0.4, 0.45, 0.5, 0.55, 0.6, 0.7, 0.85, 0.9, 1];
    for (const rule of Object.values(catalog)) {
      for (const severity of sampleValues.map((v) => sev(rule, v))) {
        expect(["error", "warn", null]).toContain(severity);
      }
    }
  });
});
