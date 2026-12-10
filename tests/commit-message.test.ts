/**
 * The commit-message checker is a gate: git and the harness read its exit code, so the test asks
 * the process for that code and for the finding it prints.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = "scripts/check-commit-message.ts";

function check(message: string): { code: number | null; stderr: string } {
  const file = join(mkdtempSync(join(tmpdir(), "commit-msg-")), "message.txt");
  writeFileSync(file, message);
  const run = spawnSync("bun", [SCRIPT, file], { encoding: "utf8" });
  return { code: run.status, stderr: run.stderr };
}

describe("the commit-message checker", () => {
  test("a subject in the repo's format passes", () => {
    expect(check("sdk(feat): name the message parts\n").code).toBe(0);
  });

  test("a subject without a package is refused, and the finding names the line", () => {
    const { code, stderr } = check("add the thing\n");
    expect(code).toBe(1);
    expect(stderr).toContain("message.txt:1: the subject does not read");
    expect(stderr).toContain("fix: name the package");
  });

  test("a body line past the width is refused", () => {
    const long = "w".repeat(101);
    const { code, stderr } = check(`sdk(feat): keep the body narrow\n\n${long}\n`);
    expect(code).toBe(1);
    expect(stderr).toContain("message.txt:3: the body line is 101 characters");
  });

  test("a subject git writes itself is left alone", () => {
    expect(check('Merge branch "main" into feature\n').code).toBe(0);
    expect(check('Revert "sdk(feat): name the parts"\n').code).toBe(0);
  });

  test("a trailer with no value is refused", () => {
    const { code, stderr } = check("sdk(feat): keep a trailer honest\n\nRefs:\n");
    expect(code).toBe(1);
    expect(stderr).toContain("the trailer has no value");
  });
});
