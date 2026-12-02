import { describe, expect, test } from "bun:test";
import { candidatesOf } from "./decompose.ts";

const SHELL = [
  "main() {",
  '  read -r commit < "${tmp}/COMMIT"',
  '  if [ -z "$commit" ]; then',
  '    echo "no commit" >&2',
  "    return 1",
  "  fi",
  '  ldd_out="$(ldd --version 2>&1)" || true',
  "}",
  "",
].join("\n");

describe("candidatesOf", () => {
  test("indentation gives blocks at the depth that has structure, spans absolute", () => {
    const parts = candidatesOf(SHELL);
    // depth 0 has two blocks (the braces); depth 2 has the statements: those are the parts
    expect(parts.map((part) => part.span)).toEqual([
      { start: 2, end: 2 },
      { start: 3, end: 5 },
      { start: 6, end: 6 },
      { start: 7, end: 7 },
    ]);
    expect(parts.every((part) => part.subject === "line")).toBe(true);
    // a block that opens a multi-line body carries the whole body
    expect(parts[1]!.text).toContain('echo "no commit"');
  });

  test("prose has no indentation to read, so it gives word windows with char spans", () => {
    const prose = "The team should consider whether this claim is specific enough to act on today.";
    const parts = candidatesOf(prose);
    expect(parts.every((part) => part.subject === "char")).toBe(true);
    expect(parts[0]!.span.start).toBe(0);
    // every window is a slice of the text it came from, so a span can be quoted back
    for (const part of parts) expect(prose.slice(part.span.start, part.span.end)).toBe(part.text);
  });

  test("one line is one part, never nothing", () => {
    const parts = candidatesOf("export const one = 1;");
    expect(parts).toHaveLength(1);
    expect(parts[0]!.subject).toBe("char");
    expect(parts[0]!.text).toBe("export const one = 1;");
  });

  test("indexes are the order the parts were derived in, so a question can name one", () => {
    const parts = candidatesOf(SHELL);
    expect(parts.map((part) => part.index)).toEqual([0, 1, 2, 3]);
  });
});
