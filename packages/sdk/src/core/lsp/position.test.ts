import { describe, expect, test } from "bun:test";
import { toPosition, toSpan } from "./position.ts";
import type { Span } from "../types.ts";

// "a𐐀b": a = 1 byte, 𐐀 (U+10400) = 4 bytes and 2 UTF-16 code subjects, b = 1 byte. The b sits at
// byte 5, at UTF-16 character 3, at UTF-8 character 5.
const SOURCE = "a𐐀b";
const B: Span = {
  start: { line: 1, column: 5 },
  end: { line: 1, column: 6 },
  startByte: 5,
  endByte: 6,
};

describe("byte coordinates to LSP positions", () => {
  test("utf-16 counts the surrogate pair as two characters", () => {
    expect(toPosition(B, SOURCE, "utf-16")).toEqual({ line: 0, character: 3 });
  });

  test("utf-8 counts the astral character as one character", () => {
    expect(toPosition(B, SOURCE, "utf-8")).toEqual({ line: 0, character: 5 });
  });

  test("utf-16 positions come back as the same bytes", () => {
    expect(
      toSpan(
        { start: { line: 0, character: 3 }, end: { line: 0, character: 4 } },
        SOURCE,
        "utf-16",
      ),
    ).toEqual(B);
  });

  test("utf-8 positions come back as the same bytes", () => {
    expect(
      toSpan({ start: { line: 0, character: 5 }, end: { line: 0, character: 6 } }, SOURCE, "utf-8"),
    ).toEqual(B);
  });
});
