import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// The guide quotes the node domain's rule in full, from the file that defines it. A quote drifts the moment the rule changes, and
// a reader cannot tell which lines are illustration; so the block is the file, and this test says so.

const GUIDE = "docs/guides/composing-rules.md";
const RULE = "packages/rules/node/src/should-use-stdlib.ts";

function tsBlocks(markdown: string): string[] {
  return [...markdown.matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1] ?? "");
}

describe("the composing-rules guide", () => {
  test("quotes the node rule exactly, and quotes it once", () => {
    const blocks = tsBlocks(readFileSync(GUIDE, "utf8"));
    // Every block is read, so a guide that lost its examples fails here rather than passing empty.
    expect(blocks.length).toBeGreaterThanOrEqual(1);
    const quoted = blocks.filter((block) => block.includes("should_use_stdlib = defineRule"));
    expect(quoted).toHaveLength(1);
    expect(quoted[0]).toBe(readFileSync(RULE, "utf8"));
  }, 30_000);
});
