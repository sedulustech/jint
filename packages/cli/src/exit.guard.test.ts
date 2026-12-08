import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT, EXIT_CODES } from "./exit.ts";

/**
 * The exit table is complete and documented. The ban on a bare number at an exit site lives in the
 * linter (anti-slop/no-bare-exit-code), which reads the syntax tree; this file keeps what a lint
 * rule cannot see: every code appears once in the table, and the reference lists every row.
 */
const SRC = import.meta.dir;

describe("exit-code table guard", () => {
  test("the table documents every code once", () => {
    expect(EXIT_CODES.map((row) => row.code).sort()).toEqual(Object.values(EXIT).sort());
  });

  test("the CLI reference lists every row of the table", () => {
    const page = readFileSync(join(SRC, "..", "..", "..", "docs", "reference", "cli.md"), "utf8");
    const rows = page.split("\n").map((line) => line.split("|").map((cell) => cell.trim()));
    for (const row of EXIT_CODES) {
      expect(rows).toContainEqual(["", `\`${row.code}\``, row.meaning, ""]);
    }
  });
});
