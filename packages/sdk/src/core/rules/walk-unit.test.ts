import { describe, expect, test } from "bun:test";
import { walkSubject } from "./walk-subject.ts";
import type { Subject } from "../types.ts";

// A piped string carries no extension, so only a declared language maps it to a grammar. These
// cases pin the walk itself: no classifier, no CLI, no HTTP.

function strSubject(content: string, path = "str:stdin"): Subject {
  return { source: "str", state: { path, content, id: "s" } };
}

const TEXT = "First paragraph.\n\nSecond paragraph.";

describe("walkSubject on a piped string", () => {
  test("a declared language parses the text, and its elements carry spans into it", async () => {
    const walked = await walkSubject(strSubject(TEXT), { language: "markdown" });
    expect(walked.failed).toBeNull();
    expect(walked.inventory.map((e) => [e.capture, e.span.start.line, e.span.end.line])).toEqual([
      ["paragraph", 1, 2],
      ["paragraph", 3, 3],
    ]);
  });

  test("a declared path maps the language with no flag, the way a file's extension does", async () => {
    const walked = await walkSubject(strSubject(TEXT, "message.md"));
    expect(walked.failed).toBeNull();
    expect(walked.inventory).toHaveLength(2);
  });

  test("no language and no path: the walk names the flag, and nothing is parsed", async () => {
    const walked = await walkSubject(strSubject(TEXT));
    expect(walked.inventory).toEqual([]);
    expect(walked.failed).toContain("declare it with --language");
  });
});
