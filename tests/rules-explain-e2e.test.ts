import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "./helpers/cli.ts";
import { rmScratchTree, scratchDir } from "./helpers/dir.ts";

// `jint rules explain <rule> [path...]` end-to-end: the composed question for one subject, the
// command a reader runs when a finding's tier is not enough. It composes only - no classifier, no
// key, no record.

const DIR = scratchDir("jint-rules-explain");
afterAll(() => rmScratchTree(DIR));

const FIXTURE = [
  "export function alpha() {",
  "  return 1;",
  "}",
  "",
  "export function beta() {",
  "  return 2;",
  "}",
  "",
].join("\n");

const CONFIG = `
import { defineRule } from "jint:sdk";

const names_its_work = defineRule({
  name: "names_its_work",
  target: "functions",
  instructions: (fn) => \`Does \\\`\${fn.name}\\\` say what it does?\`,
  criteria: { true: "The name reads as a verb phrase.", false: "The name does not read as a verb phrase." },
  handle: { warn: { greater_than: 0.4 }, error: { greater_than: 0.8 } },
});

export default { input: "fixture.ts", rules: { use: [names_its_work] } };
`;

function setup(): string {
  const dir = join(DIR, "project");
  rmScratchTree(dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "fixture.ts"), FIXTURE);
  writeFileSync(join(dir, "jint.config.ts"), CONFIG);
  return dir;
}

describe("cli: rules explain", () => {
  test("a composed rule prints one question per subject, naming each function", async () => {
    const dir = setup();
    const r = await runCli(["rules", "explain", "names_its_work", "fixture.ts"], { cwd: dir });
    expect(r.code).toBe(0);
    // one block per function: the subject, its tier, both sides of the boundary, then the question
    expect(r.stdout).toContain("fixture.ts#d0");
    expect(r.stdout).toContain("fixture.ts#d1");
    expect(r.stdout).toContain("asks: Does `alpha` say what it does?");
    expect(r.stdout).toContain("asks: Does `beta` say what it does?");
    expect(r.stdout).toContain("warn > 0.4 · error > 0.8");
    expect(r.stdout).toContain("1  The name reads as a verb phrase.");
  });

  test("--json carries the composed schema, so a caller reads the value a call would send", async () => {
    const dir = setup();
    const r = await runCli(["rules", "explain", "names_its_work", "fixture.ts", "--json"], {
      cwd: dir,
    });
    expect(r.code).toBe(0);
    const explained = JSON.parse(r.stdout) as { input: string; schema: { instructions: string } }[];
    expect(explained).toHaveLength(2);
    expect(explained[0]!.schema.instructions).toContain("`alpha`");
  });

  test("an unknown rule names what the config does declare", async () => {
    const dir = setup();
    const r = await runCli(["rules", "explain", "no_such_rule", "fixture.ts"], { cwd: dir });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown rule 'no_such_rule'");
    expect(r.stderr).toContain("names_its_work");
  });
});
