import { describe, expect, test } from "bun:test";
import { validateConfig } from "../../config/load.ts";
import { ruleDigest } from "../rule-digest.ts";
import { compileElementQuestions } from "./classify.ts";
import { composeRule, defineRule, resolveDeclaration } from "./spec.ts";
import type { FunctionElement, Span } from "@jint/contract";

const SPAN: Span = {
  start: { line: 1, column: 0 },
  end: { line: 3, column: 0 },
  startByte: 0,
  endByte: 40,
};

const functionElement = (name: string): FunctionElement => ({
  kind: "function",
  name,
  label: "d0",
  span: SPAN,
});

const STATIC_RULE = defineRule({
  name: "static_rule",
  target: "functions",
  instructions: "Does this function do one job?",
  criteria: { true: "It does one job.", false: "It does more than one job." },
  handle: { warn: { greater_than: 0.5 }, error: { greater_than: 0.75 } },
});

describe("resolveRuleSpec", () => {
  test("a static rule produces the same schema it always did", () => {
    const resolved = resolveDeclaration(STATIC_RULE, functionElement("one_job"), "") as unknown;
    expect(resolved).toEqual(STATIC_RULE);
  });

  test("a function instructions field reads each element it is handed", () => {
    const rule = defineRule({
      name: "names_the_stdlib_call",
      target: "functions",
      instructions: (fn) => `Does \`${fn.name}()\` reimplement a stdlib function?`,
      criteria: { true: "It does.", false: "It does not." },
      handle: { warn: { greater_than: 0.6 } },
    });
    const first = resolveDeclaration(rule, functionElement("fileExtension"), "").instructions;
    const second = resolveDeclaration(rule, functionElement("uniqueValues"), "").instructions;
    expect(first).toContain("fileExtension()");
    expect(second).toContain("uniqueValues()");
    expect(first).not.toBe(second);
  });

  test("every composable field may be composed from the element", () => {
    const rule = defineRule({
      name: "composes_all_three",
      target: "functions",
      instructions: (fn) => `Is ${fn.name} too broad?`,
      criteria: (fn) => ({ true: `${fn.name} does two jobs.`, false: `${fn.name} does one.` }),
      handle: () => ({ warn: { greater_than: 0.4 } }),
    });
    expect(resolveDeclaration(rule, functionElement("loadConfig"), "")).toMatchObject({
      instructions: "Is loadConfig too broad?",
      criteria: { true: "loadConfig does two jobs.", false: "loadConfig does one." },
      handle: { warn: { greater_than: 0.4 } },
    });
  });

  test("a composed field reads the text the classifier will be given", () => {
    const rule = defineRule({
      name: "asks_about_the_document",
      target: "files",
      instructions: (_file, text) => `The document has ${text.split("\n\n").length} paragraphs.`,
      criteria: { true: "t", false: "f" },
      handle: { warn: { greater_than: 0.5 } },
    });
    const resolved = resolveDeclaration(
      rule,
      { kind: "file", span: SPAN, label: "f0", content: "" } as never,
      "one\n\ntwo\n\nthree",
    );
    expect(resolved.instructions).toBe("The document has 3 paragraphs.");
  });

  test("a target outside Elements does not typecheck", () => {
    const bad = defineRule({
      name: "bad_target",
      // @ts-expect-error a target the engine cannot route is a compile error
      target: "nope",
      instructions: "q",
      criteria: { true: "t", false: "f" },
      handle: { warn: { greater_than: 0.5 } },
    });
    void bad;
  });
});

describe("composition", () => {
  test("a composing function reads the real element, at the composition", () => {
    const declaration = defineRule({
      name: "real_element_check",
      target: "functions",
      instructions: (fn) => `Is ${fn.name} one job?`,
      criteria: { true: "t", false: "f" },
      handle: { warn: { greater_than: 0.5 } },
    });
    const loaded = validateConfig({ rules: { use: [declaration] } }, "inline").rules[0]!;
    const questions = compileElementQuestions([loaded], functionElement("real_name"), "");
    expect(questions.real_element_check!.instructions).toBe("Is real_name one job?");
  });

  test("a composition that returns a field of the wrong type stops the run, naming the rule", () => {
    const malformed = {
      ...STATIC_RULE,
      name: "malformed_composition",
      instructions: () => 42,
    };
    const loaded = validateConfig({ rules: { use: [malformed] } }, "inline").rules[0]!;
    expect(() =>
      composeRule(
        loaded,
        functionElement("f"),
        "",
        { path: "src/a.ts", content: "", elements: [] },
        "src/a.ts",
      ),
    ).toThrow(/rule 'malformed_composition' composed an invalid schema for src\/a.ts/);
  });

  test("a composing function that throws fails at the composition, not at load", () => {
    const throwing = {
      ...STATIC_RULE,
      name: "throwing_composition",
      instructions: () => {
        throw new Error("no subject");
      },
    };
    const loaded = validateConfig({ rules: { use: [throwing] } }, "inline").rules[0]!;
    expect(() =>
      composeRule(
        loaded,
        functionElement("f"),
        "",
        { path: "src/a.ts", content: "", elements: [] },
        "src/a.ts",
      ),
    ).toThrow(/no subject/);
  });

  test("a composed rule's digest records no question, criteria or tier", () => {
    const declaration = defineRule({
      name: "composed_digest",
      target: "functions",
      instructions: (fn) => `Does \`${fn.name}()\` reimplement a platform call?`,
      criteria: { true: "t", false: "f" },
      handle: { warn: { greater_than: 0.5 } },
    });
    const loaded = validateConfig({ rules: { use: [declaration] } }, "inline").rules[0]!;
    const digest = ruleDigest(loaded);
    expect(JSON.stringify(digest)).not.toContain("example");
    expect(digest.instructions).toBeUndefined();
    expect(digest.criteria).toBeNull();
  });

  test("a JSON-shaped config with literal fields still loads", () => {
    const loaded = validateConfig(
      {
        input: "src",
        rules: {
          use: [
            {
              name: "literal_rule",
              target: "functions",
              instructions: "Is it one job?",
              criteria: { true: "t", false: "f" },
              handle: { warn: { greater_than: 0.5 } },
            },
          ],
        },
      },
      "jint.config.json",
    );
    expect(loaded.rules[0]!.name).toBe("literal_rule");
    expect(loaded.rules[0]!.schema!.instructions).toBe("Is it one job?");
  });
});
