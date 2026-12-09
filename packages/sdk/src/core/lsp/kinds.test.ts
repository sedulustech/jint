import { describe, expect, test } from "bun:test";
import { COVERAGE_ACTION_MESSAGE } from "../coverage.ts";
import { captureOf, SYMBOL_KINDS, unmappedKindsNote } from "./kinds.ts";

describe("SymbolKind to a jint capture", () => {
  test("all 26 values are total: each maps, or is recorded as unmapped", () => {
    expect(SYMBOL_KINDS).toHaveLength(26);
    for (const kind of SYMBOL_KINDS) {
      const capture = captureOf(kind);
      if (capture === undefined) {
        expect(unmappedKindsNote([kind])).toContain(`SymbolKind ${kind}`);
      } else {
        expect(capture).toBeString();
      }
    }
  });

  test("an unmapped kind produces one aggregated note ending with the issue clause", () => {
    const note = unmappedKindsNote([15, 24, 15]);
    expect(note).not.toBeNull();
    expect(note).toContain("SymbolKind 15");
    expect(note).toContain("SymbolKind 24");
    expect(note).not.toContain("SymbolKind 15, SymbolKind 15");
    expect(note).toEndWith(COVERAGE_ACTION_MESSAGE);
  });

  test("no unmapped kind produces no note", () => {
    expect(unmappedKindsNote([])).toBeNull();
  });
});
