import { describe, expect, test } from "bun:test";
import { SymbolKind } from "vscode-languageserver-protocol";
import { decompose, type InventoryElement } from "../../grammars/walk.ts";
import { absentRelations, type Relations } from "../../relations/relations.ts";
import { rulesForElement } from "../classify.ts";
import {
  resolveAllCustomTargets,
  runCustomRules,
  tsElementsOf,
  type ResolvedCustomTarget,
  type ResolvedCustomTargets,
} from "./execute.ts";
import type { AnyState, ClassifiedAnswer, Classifier, QuestionSchema } from "../../types.ts";
import type { CustomElement, CustomRule } from "./schema.ts";

/** Splits an element inventory by path the way lint hands it over (one file here). */
async function oneFile(
  source: string,
  path = "src/fixture.ts",
): Promise<Map<string, readonly InventoryElement[]>> {
  const inv = await decompose(source, "typescript");
  return new Map([[path, [...inv.definitions, ...inv.comments, ...inv.imports]]]);
}

// The fixture exercises the comment-target pair split: alpha is DOCUMENTED (its leading run is
// the pair frame -> target "comments"), the trailing run is unowned (-> "loose-comments").
const SOURCE = [
  "// alpha reads the config once.",
  "export function alpha() {",
  "  return 1;",
  "}",
  "",
  "export const beta = () => 2;",
  "",
  "",
  "// a standalone comment (two blank lines keep it standalone)",
].join("\n");

interface Call {
  state: AnyState;
  questions: Record<string, QuestionSchema>;
}

/** A classifier that records calls and answers a fixed probability per rule. */
function fakeClassifier(value: number, calls: Call[] = [], error: Error | null = null): Classifier {
  return async (state, questions) => {
    calls.push({ state, questions });
    if (error !== null) throw error;
    const answers: Record<string, ClassifiedAnswer> = {};
    for (const name of Object.keys(questions)) answers[name] = { value };
    return answers;
  };
}

/** Narrows a resolved entry to its targets (tests only ever resolve valid rules). */
function targetsOf(resolved: ResolvedCustomTarget): readonly CustomElement[] {
  expect("targets" in resolved).toBe(true);
  return "targets" in resolved ? resolved.targets : [];
}

const spec = (state: Record<string, unknown>) => ({
  instructions: "i",
  criteria: { true: "t", false: "f" },
  state,
});

async function run(
  rule: CustomRule,
  inventory: Map<string, readonly InventoryElement[]>,
  classifier: Classifier,
): Promise<Awaited<ReturnType<typeof runCustomRules>>> {
  const resolved: ResolvedCustomTargets = resolveAllCustomTargets([rule], inventory);
  return runCustomRules([rule], resolved, classifier, () => false, absentRelations());
}

function ruleOf(patch: Partial<CustomRule>): CustomRule {
  return {
    name: "is_test_rule",
    target: "comments",
    classify: () => spec({ source: "x" }),
    handle: { warn: { greater_than: 0.5 }, error: { greater_than: 0.9 } },
    ...patch,
  } as CustomRule;
}

describe("cross-tier target consistency (the drift killer)", () => {
  /** A fixture with comment-role elements AND a code element carrying an attachedComment. */
  const COMMENTED = [
    "// leading run consumed into alpha",
    "export function alpha() {",
    "  return 1;",
    "}",
    "",
    "",
    "// a standalone comment (two blank lines keep it standalone)",
  ].join("\n");

  test("JSON-tier rulesForElement and custom-tier selection return the SAME element set for every element target", async () => {
    const inv = await decompose(COMMENTED, "typescript");
    const inventory = [...inv.definitions, ...inv.comments, ...inv.imports];
    // the pair split: alpha (documented) is a "comments" match, the standalone run is
    // "loose-comments", and both tiers must pick the same set for each
    expect(inventory.some((e) => (e.attachedComment?.length ?? 0) > 0)).toBe(true);
    expect(inventory.some((e) => e.capture === "comment")).toBe(true);
    const fakeRule = (target: string) =>
      ({
        name: "consistency_probe",
        target,
        classify: () => ({ instructions: "i", criteria: { true: "t", false: "f" }, state: {} }),
      }) as never;
    for (const target of [
      "comments",
      "loose-comments",
      "functions",
      "definitions",
      "imports",
    ] as const) {
      const jsonPicked = inventory.filter((e) => rulesForElement([fakeRule(target)], e).length > 0);
      const resolved = resolveAllCustomTargets(
        [fakeRule(target)],
        new Map([["src/fixture.ts", inventory]]),
      );
      const tsPicked = targetsOf([...resolved.values()][0]!);
      expect(tsPicked.map((e) => e.label).sort()).toEqual(jsonPicked.map((e) => e.label).sort());
    }
  });
});

describe("resolveAllCustomTargets", () => {
  test("a string target filters the full inventory by capture", async () => {
    const inventory = await oneFile(SOURCE);
    const resolved = resolveAllCustomTargets([ruleOf({})], inventory);
    const resolvedRule = [...resolved.values()][0]!;
    // the comments pair: the documented definition (d0) ALONE - its owned comment element (c0)
    // never matches separately (narration fires once per frame); the loose standalone run (c1)
    // is loose-comments, not comments
    if (!("targets" in resolvedRule)) throw new Error("expected a resolved target list");
    expect(resolvedRule.targets.map((t) => t.label)).toEqual(["d0"]);
    expect(resolvedRule.targets.map((t) => t.capture)).toEqual(["function"]);
  });

  test("the loose-comments target picks only the unowned run", async () => {
    const inventory = await oneFile(SOURCE);
    const resolved = resolveAllCustomTargets([ruleOf({ target: "loose-comments" })], inventory);
    const resolvedRule = [...resolved.values()][0]!;
    if (!("targets" in resolvedRule)) throw new Error("expected a resolved target list");
    expect(resolvedRule.targets.map((t) => t.label)).toEqual(["c1"]);
    expect(resolvedRule.targets.every((t) => t.capture === "comment")).toBe(true);
  });

  test("oversized elements never enter TS targets (same backstop as the JSON tier)", async () => {
    const inv = await oneFile(SOURCE);
    const oversized: InventoryElement = {
      ...[...inv.get("src/fixture.ts")!][0]!,
      label: "d9",
      oversized: true,
    };
    const inventory = [...inv.get("src/fixture.ts")!, oversized];
    for (const target of [
      "comments",
      "loose-comments",
      "functions",
      "definitions",
      "imports",
    ] as const) {
      const resolved = resolveAllCustomTargets(
        [ruleOf({ target })],
        new Map([["src/fixture.ts", inventory]]),
      );
      const targets = targetsOf([...resolved.values()][0]!);
      expect(targets.some((e) => e.label === "d9")).toBe(false);
    }
    // ...and not even the function-selection form sees it: the view excludes the element.
    const seen = resolveAllCustomTargets(
      [ruleOf({ target: (elements) => elements })],
      new Map([["src/fixture.ts", inventory]]),
    );
    const all = targetsOf([...seen.values()][0]!);
    expect(all.some((e) => e.label === "d9")).toBe(false);
  });

  test("a dangling parent label throws instead of silently nulling", () => {
    const dangling = {
      label: "d0",
      span: {
        start: { line: 1, column: 0 },
        end: { line: 1, column: 1 },
        startByte: 0,
        endByte: 1,
      },
      content: "x",
      nodeType: "function_declaration",
      capture: "function",
      internalCommentCount: 0,
      parent: "d99",
    } as InventoryElement;
    expect(() => tsElementsOf([dangling], "src/fixture.ts", "")).toThrow(/d99/);
  });

  test("the function form receives the FULL inventory and is evaluated ONCE", async () => {
    const inventory = await oneFile(SOURCE);
    let evaluations = 0;
    let seen: readonly CustomElement[] = [];
    const rule = ruleOf({
      target: (elements) => {
        evaluations++;
        seen = elements;
        return elements.filter((e) => e.capture === "function");
      },
    });
    const resolved = resolveAllCustomTargets([rule], inventory);
    const resolvedRule = [...resolved.values()][0]!;
    expect(evaluations).toBe(1);
    // the full walk inventory: alpha + its owned comment element + beta + the loose run
    expect(seen).toHaveLength(4);
    expect("targets" in resolvedRule && resolvedRule.targets).toHaveLength(2);
  });

  test("a throwing target function resolves to RULE_FAILED, not a crash", async () => {
    const inventory = await oneFile(SOURCE);
    const rule = ruleOf({
      target: () => {
        throw new Error("bad selection");
      },
      handle: () => [],
    });
    const phase = await run(rule, inventory, fakeClassifier(0.9));
    expect(phase.events).toHaveLength(1);
    expect(phase.events[0]?.type).toBe("error");
    expect(phase.events[0]?.type === "error" && phase.events[0].error.code).toBe("RULE_FAILED");
  });
});

describe("tsElementsOf — materialized parent view", () => {
  test("CustomElement.parent links a nested element to its owner; top-level is null", async () => {
    const inv = await decompose(
      ["class Widget {", "  render(): string {", "    return 'x';", "  }", "}"].join("\n"),
      "typescript",
    );
    const inventory = [...inv.definitions, ...inv.comments, ...inv.imports];
    const elements = tsElementsOf(inventory, "src/w.ts", "");
    const klass = elements.find((e) => e.capture === "class")!;
    const method = elements.find((e) => e.capture === "method")!;
    expect(klass.parent).toBeNull();
    expect(method.parent?.id).toBe(klass.id);
    // The parent chain materializes the SAME view (shared element identity).
    expect(method.parent?.source).toBe(klass.source);
  });

  test("a rule's element carries the id the walk minted, and keeps the label apart", async () => {
    const inv = await decompose("function f() {}\nfunction g() {}\n", "typescript");
    const elements = tsElementsOf(inv.definitions, "src/f.ts", "");
    expect(elements.map((e) => e.id)).toEqual(inv.definitions.map((d) => d.id));
    expect(elements.map((e) => e.label)).toEqual(["d0", "d1"]);
    expect(new Set(elements.map((e) => e.id)).size).toBe(2);
  });
});

describe("runCustomRules — impossible state fails loud", () => {
  test("a rule missing from the resolution map throws (never a silent skip)", async () => {
    const inventory = await oneFile(SOURCE);
    const rule = ruleOf({});
    await expect(
      runCustomRules(
        [rule],
        resolveAllCustomTargets([], new Map()),
        fakeClassifier(0.9),
        () => false,
        absentRelations(),
      ),
    ).rejects.toThrow(/no resolution entry/);
    void inventory;
  });
});

// Scoping is a cross-tier feature — the custom tier must be TESTED, not
// just compiled. Zero-cost filtering on BOTH selection paths, and the note the JSON tier emits.
describe("per-rule scoping on the custom tier", () => {
  test("zero-cost: a scoped-out element costs zero provider calls (grammar path)", async () => {
    const inventory = await oneFile(SOURCE, "tests/fixture.ts");
    const calls: Call[] = [];
    const phase = await run(
      ruleOf({ exclude: ["tests/**"] }),
      inventory,
      fakeClassifier(0.8, calls),
    );
    expect(calls).toHaveLength(0);
    expect(phase.events.some((e) => e.type === "classification")).toBe(false);
    // the gap is signal: one run-level note names the rule and the skipped count
    const notes = phase.events.filter((e) => e.type === "note");
    expect(notes).toHaveLength(1);
    expect(notes[0]?.type === "note" && notes[0].note).toBe(
      // comments resolves the documented definition alone - the frame speaks for its comment
      'custom rule "is_test_rule": scope excluded 1 element(s)',
    );
  });

  test("zero-cost: scoping filters selection-function picks before any call", async () => {
    const inventory = await oneFile(SOURCE, "tests/fixture.ts");
    const calls: Call[] = [];
    const phase = await run(
      ruleOf({
        target: (elements) => elements, // picks everything; the scope subtracts
        exclude: ["tests/**"],
      }),
      inventory,
      fakeClassifier(0.8, calls),
    );
    expect(calls).toHaveLength(0);
    expect(phase.events.some((e) => e.type === "note" && e.note.includes("scope excluded"))).toBe(
      true,
    );
  });

  test("an in-scope rule emits no note and judges normally", async () => {
    const inventory = await oneFile(SOURCE, "src/fixture.ts");
    const calls: Call[] = [];
    const phase = await run(
      ruleOf({ exclude: ["tests/**"] }),
      inventory,
      fakeClassifier(0.8, calls),
    );
    // comments resolves ONE target: the pair frame (the owned element never matches separately)
    expect(calls).toHaveLength(1);
    expect(phase.events.some((e) => e.type === "note")).toBe(false);
  });
});

describe("runCustomRules — PROVIDER_RESPONSE_INVALID guard", () => {
  test("a missing answer streams PROVIDER_RESPONSE_INVALID, never a classification", async () => {
    const inventory = await oneFile(SOURCE);
    const phase = await run(ruleOf({}), inventory, async () => ({}));
    // comments resolves the frame alone; the call fails the guard, no classification results
    expect(phase.events).toHaveLength(1);
    expect(phase.events[0]?.type).toBe("error");
    expect(phase.events[0]?.type === "error" && phase.events[0].error.code).toBe(
      "PROVIDER_RESPONSE_INVALID",
    );
  });

  test("a non-finite answer streams PROVIDER_RESPONSE_INVALID too", async () => {
    const inventory = await oneFile(SOURCE);
    const phase = await run(ruleOf({}), inventory, async (_s, q) =>
      Object.fromEntries(Object.keys(q).map((k) => [k, { value: Number.NaN }])),
    );
    expect(
      phase.events.some((e) => e.type === "error" && e.error.code === "PROVIDER_RESPONSE_INVALID"),
    ).toBe(true);
    expect(phase.events.some((e) => e.type === "classification")).toBe(false);
  });
});

describe("walk-first resolution (multi-file)", () => {
  test("the target function sees the inventories of EVERY walked file: resolution runs after the full walk", async () => {
    const a = await oneFile(SOURCE, "src/a.ts");
    const b = await oneFile(SOURCE, "src/b.ts");
    const inventory = new Map([...a, ...b]);
    let seenPaths: string[] = [];
    const rule = ruleOf({
      target: (elements) => {
        seenPaths = [...new Set(elements.map((e) => e.path))];
        return elements.filter((e) => e.capture === "comment");
      },
    });
    const resolved = resolveAllCustomTargets([rule], inventory);
    const targets = targetsOf([...resolved.values()][0]!);
    // Both files were fully walked BEFORE resolution: one comment per file, both visible.
    expect(seenPaths.sort()).toEqual(["src/a.ts", "src/b.ts"]);
    // each file contributes two comments targets (its documented definition + owned comment)
    expect([...new Set(targets.map((t) => t.path))].sort()).toEqual(["src/a.ts", "src/b.ts"]);
  });
});

describe("runCustomRules — classification", () => {
  test("fan-out: N targets -> N classifier invocations, one question each, slice-of-one state", async () => {
    const inventory = await oneFile(SOURCE);
    const calls: Call[] = [];
    const phase = await run(
      ruleOf({ target: ["functions", "comments"] }),
      inventory,
      fakeClassifier(0.8, calls),
    );
    expect(calls).toHaveLength(2); // 2 functions; the comment rides alpha's frame
    for (const call of calls) {
      expect(Object.keys(call.questions)).toEqual(["is_test_rule"]);
      expect(call.questions["is_test_rule"]?.type).toBe("noul");
    }
    const classifications = phase.events.filter((e) => e.type === "classification");
    expect(classifications).toHaveLength(2);
  });

  test("state synthesis is free: the composed state reaches the classifier verbatim", async () => {
    const inventory = await oneFile(SOURCE);
    const calls: Call[] = [];
    await run(
      ruleOf({
        classify: (target) =>
          spec({
            comment: target.source,
            path: target.file.path,
            made_up: { a: 1 },
          }) as never,
      }),
      inventory,
      fakeClassifier(0.8, calls),
    );
    // the documented definition is the ONLY target (the frame speaks for its comment);
    // CustomElement.source is the element's own text - the attached run travels on
    // attachedComment, never folded into source
    expect(calls[0]?.state as unknown as Record<string, unknown>).toEqual({
      comment: "export function alpha() {\n  return 1;\n}",
      path: "src/fixture.ts",
      made_up: { a: 1 },
    });
  });

  test("classifications bind to the target's span", async () => {
    const inventory = await oneFile(SOURCE);
    const phase = await run(ruleOf({}), inventory, fakeClassifier(0.8));
    const classification = phase.events.find((e) => e.type === "classification");
    // identity is path#uuidv4 (json-tier scheme) — assert the shape, not a minted uuid
    expect(
      classification?.type === "classification" && classification.classification.input,
    ).toMatch(/^src\/fixture\.ts#\w{8}-\w{4}-\w{4}-\w{4}-\w{12}$/);
  });

  test("a throwing classify is RULE_FAILED per element; the run continues", async () => {
    const inventory = await oneFile(SOURCE);
    const calls: Call[] = [];
    let n = 0;
    const phase = await run(
      ruleOf({
        target: ["functions", "comments"],
        classify: (self) => {
          n++;
          if (n === 1) throw new Error("rule bug");
          return spec({ source: self.source });
        },
      }),
      inventory,
      fakeClassifier(0.8, calls),
    );
    const errors = phase.events.filter((e) => e.type === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.type === "error" && errors[0].error.code).toBe("RULE_FAILED");
    expect(errors[0]?.type === "error" && errors[0].error.message).toContain("rule bug");
    expect(calls).toHaveLength(1); // the other element still classified
  });

  test("classify may return a Promise: the engine awaits it", async () => {
    const inventory = await oneFile(SOURCE);
    const phase = await run(
      ruleOf({
        classify: async () => spec({ source: "x" }),
        handle: { warn: { greater_than: 0.5 } },
      }),
      inventory,
      fakeClassifier(0.1),
    );
    expect(phase.events.some((e) => e.type === "classification")).toBe(true);
    expect(phase.events.some((e) => e.type === "error")).toBe(false);
  });

  test("a Promise from sync-only state is still a contract violation (RULE_FAILED)", async () => {
    const inventory = await oneFile(SOURCE);
    const phase = await run(
      ruleOf({
        classify: undefined,
        instructions: "i",
        criteria: { true: "t", false: "f" },
        state: (() => Promise.resolve({})) as unknown as CustomRule["state"],
        handle: { warn: { greater_than: 0.5 } },
      }),
      inventory,
      fakeClassifier(0.8),
    );
    expect(phase.events.some((e) => e.type === "error" && e.error.code === "RULE_FAILED")).toBe(
      true,
    );
  });

  test("a spec schema violation fails loud naming the rule and the element", async () => {
    const inventory = await oneFile(SOURCE);
    const phase = await run(
      ruleOf({
        classify: () => ({ instructions: "i", criteria: { true: "t" }, state: {} }) as never,
        handle: () => [],
      }),
      inventory,
      fakeClassifier(0.8),
    );
    const error = phase.events.find((e) => e.type === "error");
    expect(error?.type === "error" && error.error.code).toBe("RULE_FAILED");
    expect(error?.type === "error" && error.error.message).toContain('custom rule "is_test_rule"');
    expect(error?.type === "error" && error.error.message).toContain("src/fixture.ts#");
    expect(error?.type === "error" && error.error.message).toContain("criteria");
  });

  test("an oversized state part is skipped with a note, never sent", async () => {
    const inventory = await oneFile(SOURCE);
    const calls: Call[] = [];
    const phase = await run(
      ruleOf({ classify: () => spec({ blob: "x".repeat(120_001) }) }),
      inventory,
      fakeClassifier(0.8, calls),
    );
    expect(calls).toHaveLength(0);
    expect(phase.events.some((e) => e.type === "note" && e.note.includes("blob"))).toBe(true);
  });

  test("a classifier transport error streams as its PROVIDER code", async () => {
    const inventory = await oneFile(SOURCE);
    const phase = await run(ruleOf({}), inventory, fakeClassifier(0, [], new Error("down")));
    const error = phase.events.find((e) => e.type === "error");
    expect(error?.type === "error" && error.error.code).toBe("INTERNAL");
  });
});

describe("runCustomRules — policy", () => {
  test("declarative handle: findings bind to the target's span", async () => {
    const inventory = await oneFile(SOURCE);
    const phase = await run(ruleOf({}), inventory, fakeClassifier(0.8));
    // ONE comments target fires: the pair frame (narration fires once per documented function)
    const findings = phase.events.filter((e) => e.type === "finding");
    expect(findings).toHaveLength(1);
    const finding = findings[0]?.type === "finding" ? findings[0].finding : null;
    expect(finding?.severity).toBe("warn");
    expect(finding?.location?.input).toBe(finding?.input);
    // target[0] is the documented definition (line 2); the owned comment element is second
    expect(finding?.location?.span.start.line).toBe(2);
  });

  test("declarative handle below warn_at stays silent (classification only)", async () => {
    const inventory = await oneFile(SOURCE);
    const phase = await run(
      ruleOf({ handle: { warn: { greater_than: 0.9 }, error: { greater_than: 0.95 } } }),
      inventory,
      fakeClassifier(0.8),
    );
    expect(phase.events.filter((e) => e.type === "finding")).toHaveLength(0);
    // one comments target measured (the frame), silent under the higher thresholds
    expect(phase.events.filter((e) => e.type === "classification")).toHaveLength(1);
  });

  test("callback handle runs ONCE, results aligned with targets, message rides the finding", async () => {
    const inventory = await oneFile(SOURCE);
    const calls: Array<{ results: readonly unknown[] }> = [];
    const phase = await run(
      ruleOf({
        target: ["functions", "comments"],
        handle: (results) => {
          calls.push({ results });
          return results.map((r, i) => ({
            severity: r.type === "noul" && r.noul > 0.7 ? ("error" as const) : null,
            message: "fix why #" + String(i) + " first",
          }));
        },
      }),
      inventory,
      fakeClassifier(0.8),
    );
    expect(calls).toHaveLength(1); // ONCE, not per element
    expect(calls[0]?.results).toHaveLength(2); // 2 functions; the comment rides alpha's frame
    const findings = phase.events.filter((e) => e.type === "finding");
    expect(findings).toHaveLength(2);
    const first = findings[0]?.type === "finding" ? findings[0].finding : null;
    expect(first?.severity).toBe("error");
    expect(first?.message).toBe("fix why #0 first");
  });

  test("a wrong-length decisions array is RULE_FAILED", async () => {
    const inventory = await oneFile(SOURCE);
    const phase = await run(ruleOf({ handle: () => [] }), inventory, fakeClassifier(0.8));
    const error = phase.events.find((e) => e.type === "error");
    expect(error?.type === "error" && error.error.code).toBe("RULE_FAILED");
    expect(error?.type === "error" && error.error.message).toContain("one decision per result");
  });
});

describe("an element's file", () => {
  test("classify sees the judged element's file: its text, and every element as the same objects", async () => {
    const inventory = await oneFile(SOURCE);
    const rule = ruleOf({
      target: "functions",
      classify: (target) =>
        spec({
          same: target.file.definitions.includes(target),
          path: target.file.path,
          source: target.file.source,
          definitions: target.file.definitions.map((d) => d.label),
          comments: target.file.comments.length,
        }),
    });
    const calls: Call[] = [];
    const resolved = resolveAllCustomTargets(
      [rule],
      inventory,
      new Map([["src/fixture.ts", SOURCE]]),
    );
    await runCustomRules(
      [rule],
      resolved,
      fakeClassifier(0.1, calls),
      () => false,
      absentRelations(),
    );
    expect(calls[0]!.state).toMatchObject({
      same: true,
      path: "src/fixture.ts",
      source: SOURCE,
      comments: 2,
    });
  });
});

describe("a rule's classify context", () => {
  const RELATIONS: Relations = {
    callers: async (subject) => ({
      status: "complete",
      subject: {
        path: "src/fixture.ts",
        name: "alpha",
        symbolKind: SymbolKind.Function,
        capture: "function",
        span: subject.span,
      },
      edges: [],
      text: "CALLERS of alpha (src/fixture.ts:2)",
    }),
    callees: async () => {
      throw new Error("callees was not asked for");
    },
    references: async () => {
      throw new Error("references was not asked for");
    },
    servers: () => [],
    notes: () => [],
    close: async () => undefined,
  };

  test("classify may await a relation and compose the state from its text", async () => {
    const inventory = await oneFile(SOURCE);
    const rule = ruleOf({
      target: "functions",
      classify: async (target, ctx) => {
        const state = await ctx.relations.callers(target);
        return spec({ source: target.source, callers: state.text });
      },
    });
    const calls: Call[] = [];
    const resolved: ResolvedCustomTargets = resolveAllCustomTargets([rule], inventory);
    await runCustomRules([rule], resolved, fakeClassifier(0.1, calls), () => false, RELATIONS);
    expect(calls[0]!.state).toMatchObject({ callers: "CALLERS of alpha (src/fixture.ts:2)" });
  });

  test("a run that made no session refuses a rule's question, and names it", async () => {
    const inventory = await oneFile(SOURCE);
    const rule = ruleOf({
      target: "functions",
      classify: async (target, ctx) => {
        const state = await ctx.relations.callers(target);
        return spec({ source: target.source, callers: state.text });
      },
    });
    const resolved: ResolvedCustomTargets = resolveAllCustomTargets([rule], inventory);
    const { events } = await runCustomRules(
      [rule],
      resolved,
      fakeClassifier(0.1),
      () => false,
      absentRelations(),
    );
    const messages = events.flatMap((event) =>
      event.type === "error" ? [event.error.message] : [],
    );
    expect(messages.join("\n")).toContain("asked the language server for callers");
    expect(messages.join("\n")).toContain("this run made no relations session");
  });

  test("a classify that never touches ctx.relations asks it for nothing", async () => {
    const inventory = await oneFile(SOURCE);
    const rule = ruleOf({
      target: "functions",
      classify: (target) => spec({ source: target.source }),
    });
    const calls: Call[] = [];
    const resolved: ResolvedCustomTargets = resolveAllCustomTargets([rule], inventory);
    // Every relations method throws: reaching one would fail the element, so a clean run proves
    // the untouched context costs nothing.
    await runCustomRules([rule], resolved, fakeClassifier(0.1, calls), () => false, RELATIONS);
    expect(calls.length).toBeGreaterThan(0);
  });
});
