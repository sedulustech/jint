import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Resolve the repo root from this file's location (.oxlint/… -> repo root). */
const ROOT = import.meta.dir.replace(/\/\.oxlint.*$/, "");
const RULE = "anti-slop(no-bare-exit-code)";

/** The rule's scope is the CLI's own source, so every probe is written at that path. */
function lint(content: string, file = "packages/cli/src/probe.ts"): string {
  const dir = mkdtempSync(join(tmpdir(), "oxlint-exit-"));
  try {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
    const cmd = `bunx --bun oxlint --config ${ROOT}/oxlint.config.ts ${dir} 2>&1`;
    try {
      return execSync(cmd, { cwd: ROOT, encoding: "utf-8", timeout: 30_000 });
    } catch (err) {
      const output = (err as { stdout?: string }).stdout;
      if (typeof output === "string") return output;
      throw err;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const fires = (content: string, file?: string) => lint(content, file).includes(RULE);

describe("no-bare-exit-code", () => {
  test("each bare shape is flagged, one per line", () => {
    const shapes = [
      "export const r = () => ({ exit: 2 });",
      "process.exit(1);",
      "process.exitCode = 3;",
      "export function f(): number {\n  return 4;\n}",
    ];
    for (const shape of shapes) {
      const out = lint(shape);
      expect(
        out.split("\n").filter((line) => line.includes(RULE)),
        shape,
      ).toHaveLength(1);
    }
  });

  test("a literal returned from a block is flagged", () => {
    expect(fires("export function f(): number {\n  return 4;\n}")).toBe(true);
  });

  test("an alias of process.exit is flagged at the alias", () => {
    expect(fires("const exit = process.exit;\nexport const go = () => exit(1);")).toBe(true);
  });

  test("the table itself passes", () => {
    expect(fires("return { exit: EXIT.unusable };")).toBe(false);
    expect(fires("process.exit(EXIT.ok);")).toBe(false);
    expect(fires("process.exitCode = EXIT.findings;")).toBe(false);
    expect(fires("return EXIT.ok;")).toBe(false);
  });

  test("a value the rule cannot read is left to a person", () => {
    expect(fires("process.exit(codeFor(input));")).toBe(false);
    expect(fires("process.exit(EXIT.ok, 2);")).toBe(false);
  });

  test("the table's own file and the tests may pin numbers", () => {
    expect(fires("return { exit: 2 };", "packages/cli/src/exit.ts")).toBe(false);
    expect(fires("expect({ exit: 2 }).toEqual(x);", "packages/cli/src/cli.test.ts")).toBe(false);
  });

  test("another package's source is out of scope", () => {
    expect(fires("return { exit: 2 };", "packages/sdk/src/probe.ts")).toBe(false);
  });
});
