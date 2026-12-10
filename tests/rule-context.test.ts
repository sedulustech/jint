import { describe, expect, jest, test } from "bun:test";
import {
  collectReport,
  defineRule,
  lint,
  quote,
  validateConfig,
  type Classifier,
  type QuestionSchema,
} from "../packages/sdk/src/index.ts";

// A composed field reads the input the element sits in: its whole text, and every element the walk
// produced. The claim runs e2e through the public SDK surface, with a stub classifier recording the
// questions the engine built.

jest.setTimeout(60_000);

/** The questions of each call, as the classifier received them. */
function recorder(): { classifier: Classifier; seen: Record<string, QuestionSchema>[] } {
  const seen: Record<string, QuestionSchema>[] = [];
  const classifier: Classifier = async (_state, questions) => {
    seen.push(questions);
    return Object.fromEntries(Object.keys(questions).map((key) => [key, { value: 0.1 }]));
  };
  return { classifier, seen };
}

describe("a composed field reads the input", () => {
  test("the instruction quotes the paragraph, and the input carries the whole text", async () => {
    const { classifier, seen } = recorder();
    const declaration = defineRule({
      name: "reads_the_input",
      target: "markdown:paragraph",
      instructions: (_paragraph, text, input) =>
        `Does ${quote(text)} sit in a ${input.content.length}-character input of ${input.elements.length} elements?`,
      criteria: { true: "It does.", false: "It does not." },
      handle: { warn: { greater_than: 0.9 } },
    });
    const config = validateConfig({ rules: { use: [declaration] } }, "inline");
    const message = "First paragraph.\n\nSecond paragraph.\n";
    await collectReport(
      lint({ config, str: { content: message }, language: "markdown", classifier }),
    );
    expect(seen.length).toBeGreaterThanOrEqual(2);
    const instructions = Object.values(seen[0]!).map((question) => question.instructions);
    expect(instructions[0]).toContain(`«First paragraph.`);
    expect(instructions[0]).toContain(`sit in a ${message.length}-character input of 2 elements`);
  }, 60_000);

  test("an element's kind and span reach the composer", async () => {
    const { classifier, seen } = recorder();
    const declaration = defineRule({
      name: "reads_element_facts",
      target: "markdown:paragraph",
      instructions: (_paragraph, text, input) => {
        const [first] = input.elements;
        return `Is ${quote(text)} the ${first?.kind} element starting at line ${first?.span.start.line}?`;
      },
      criteria: { true: "It is.", false: "It is not." },
      handle: { warn: { greater_than: 0.9 } },
    });
    const config = validateConfig({ rules: { use: [declaration] } }, "inline");
    await collectReport(
      lint({
        config,
        str: { content: "One.\n\nTwo.\n" },
        language: "markdown",
        classifier,
      }),
    );
    const instructions = Object.values(seen[0]!).map((question) => question.instructions);
    expect(instructions[0]).toContain("the paragraph element starting at line 1");
  }, 60_000);
});
