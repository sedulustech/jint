import { describe, expect, test } from "bun:test";
import { fires, lint } from "../probe.ts";

const RULE = "guards(no-bare-exit-code)";
const SOURCE = "packages/cli/src/probe.ts";

describe("no-bare-exit-code", () => {
  test("each bare shape is flagged, one per line", () => {
    const shapes = [
      "export const r = () => ({ exit: 2 });",
      "process.exit(1);",
      "process.exitCode = 3;",
      "export function f(): number {\n  return 4;\n}",
    ];
    for (const shape of shapes) {
      const out = lint(shape, SOURCE);
      expect(
        out.split("\n").filter((line) => line.includes(RULE)),
        shape,
      ).toHaveLength(1);
    }
  });

  test("an alias of process.exit is flagged at the alias", () => {
    expect(
      fires("const exit = process.exit;\nexport const go = () => exit(1);", SOURCE, RULE),
    ).toBe(true);
  });

  test("the table itself passes", () => {
    expect(fires("return { exit: EXIT.unusable };", SOURCE, RULE)).toBe(false);
    expect(fires("process.exit(EXIT.ok);", SOURCE, RULE)).toBe(false);
    expect(fires("process.exitCode = EXIT.findings;", SOURCE, RULE)).toBe(false);
    expect(fires("return EXIT.ok;", SOURCE, RULE)).toBe(false);
  });

  test("a value the rule cannot read is left to a person", () => {
    expect(fires("process.exit(codeFor(input));", SOURCE, RULE)).toBe(false);
    expect(fires("process.exit(EXIT.ok, 2);", SOURCE, RULE)).toBe(false);
  });

  test("the table's own file and the tests may pin numbers", () => {
    expect(fires("return { exit: 2 };", "packages/cli/src/exit.ts", RULE)).toBe(false);
    expect(fires("expect({ exit: 2 }).toEqual(x);", "packages/cli/src/cli.test.ts", RULE)).toBe(
      false,
    );
  });

  test("another package's source is out of scope", () => {
    expect(fires("return { exit: 2 };", "packages/sdk/src/probe.ts", RULE)).toBe(false);
  });
});
