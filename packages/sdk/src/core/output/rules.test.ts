import { describe, test, expect } from "bun:test";
import { rule } from "../../../../../tests/helpers/rule.ts";
import { catalog } from "../../../tests/test-baseline.ts";
import { describeRule, describeRules } from "./rules.ts";
import type { Rule } from "../types.ts";

/** Hand-built fixtures — every rule kind the renderer branches on; no defaults coupling. */
const noulRule = rule({
  name: "fixture_pins_artifacts",
  target: "comments",
  instructions: "Does any comment pin artifacts by name?",
  criteria: {
    true: "At least one comment pins artifacts — rename breaks it.",
    false: "No comment is coupled to identifiers.",
  },
  handle: { warn: { greater_than: 0.55 }, error: { greater_than: 0.7 } },
} as never);

const scoreRule = rule({
  kind: "score",
  name: "fixture_effort",
  target: "definitions",
  instructions: "How much effort does a reader need?",
  criteria: ["Easy: linear.", "Moderate: pause once.", "Hard: reconstruct the flow."],
  handle: { map: ["pass", "warn", "error"] },
} as never);

/** A rule with no handle at all: classification only. */
const bareRule = rule({
  name: "fixture_measure_only",
  target: "files",
  instructions: "Does anything happen at all?",
  criteria: { true: "yes", false: "no" },
} as never);

describe("describeRule", () => {
  test("noul: name, target, thresholds, question, both criteria sides", () => {
    const block = describeRule(noulRule);
    expect(block).toContain("fixture_pins_artifacts  [comments]");
    expect(block).toContain("warn > 0.55 · error > 0.7");
    expect(block).toContain("asks: Does any comment pin artifacts by name?");
    expect(block).toContain("1  At least one comment pins artifacts — rename breaks it.");
    expect(block).toContain("0  No comment is coupled to identifiers.");
  });

  test("score: level map + ordered rubric, no 1/0", () => {
    const block = describeRule(scoreRule);
    expect(block).toContain("fixture_effort  [definitions]");
    expect(block).toContain("level map: pass / warn / error");
    expect(block).toContain("asks: How much effort does a reader need?");
    expect(block).toContain("0  Easy: linear.");
    expect(block).toContain("1  Moderate: pause once.");
    expect(block).toContain("2  Hard: reconstruct the flow.");
    expect(block).not.toContain("level map: pass / warn / error ·");
  });

  test("noul error-only handle: renders the error tier alone, no warn part", () => {
    const line = describeRule({
      ...noulRule,
      schema: { ...noulRule.schema!, handle: { error: { greater_than: 0.6 } } } as never,
    });
    expect(line).toContain("[comments]\n  error > 0.6\n");
    expect(line).not.toContain("warn");
  });

  test("rule without a handle names itself as classification-only", () => {
    expect(describeRule(bareRule)).toContain("no handle (classification only)");
  });
});

describe("describeRules", () => {
  test("deterministic: same input, byte-identical block", () => {
    const a = describeRules([noulRule, scoreRule, bareRule]);
    const b = describeRules([noulRule, scoreRule, bareRule]);
    expect(a).toBe(b);
  });

  test("defaults: every rule renders with name, question, and both criteria sides — nothing trimmed", () => {
    const all = Object.values(catalog) as Rule[];
    const block = describeRules(all);
    for (const rule of all) {
      expect(block).toContain(rule.name);
      const schema = rule.schema;
      if (schema === undefined) continue;
      expect(block).toContain("asks: " + schema.instructions);
      if ("true" in schema.criteria) {
        expect(block).toContain(schema.criteria.true);
        expect(block).toContain(schema.criteria.false);
      } else {
        for (const level of Object.values(schema.criteria)) expect(block).toContain(level);
      }
    }
    // The feature's core invariant: the block carries one question per rule, no more, no less.
    expect(block.match(/asks: /g)?.length).toBe(all.length);
  });
});
