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

const KINDS_CONFIG = `
import { defineRule } from "jint:sdk";

const picks_a_shape = defineRule({
  name: "picks_a_shape",
  target: "functions",
  kind: "choice",
  instructions: (fn) => \`Which shape does \\\`\${fn.name}\\\` have?\`,
  criteria: { single: "One expression.", block: "A body of statements." },
  handle: { choices: { single: "pass", block: { level: "warn", message: "Split it." } } },
});

const grades_effort = defineRule({
  name: "grades_effort",
  target: "functions",
  kind: "score",
  instructions: "How much effort does a reader need?",
  criteria: ["Easy.", "Moderate.", "Hard."],
  handle: { map: ["pass", "warn", { level: "error", message: "Decompose it." }] },
});

const judges_the_file = defineRule({
  name: "judges_the_file",
  target: "files",
  instructions: "Is this file one subject?",
  criteria: { true: "One subject.", false: "More than one." },
  handle: { warn: { greater_than: 0.5 } },
});

export default { input: "fixture.ts", rules: { use: [picks_a_shape, grades_effort, judges_the_file] } };
`;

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

function setup(config = CONFIG, name = "project"): string {
  const dir = join(DIR, name);
  rmScratchTree(dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "fixture.ts"), FIXTURE);
  writeFileSync(join(dir, "jint.config.ts"), config);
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

  test("a choice rule prints its options and the tier each one carries", async () => {
    const dir = setup(KINDS_CONFIG, "choice");
    const r = await runCli(["rules", "explain", "picks_a_shape", "fixture.ts"], { cwd: dir });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("choice map: single pass / block warn");
    expect(r.stdout).toContain("single  One expression.");
    expect(r.stdout).toContain("asks: Which shape does `alpha` have?");
  });

  test("a score rule prints its rubric and a messaged tier as a level, not an object", async () => {
    const dir = setup(KINDS_CONFIG, "score");
    const r = await runCli(["rules", "explain", "grades_effort", "fixture.ts"], { cwd: dir });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('level map: pass / warn / error · "Decompose it."');
    expect(r.stdout).toContain("2  Hard.");
    expect(r.stdout).not.toContain("[object Object]");
  });

  test("a files rule prints one block for the file itself", async () => {
    const dir = setup(KINDS_CONFIG, "files");
    const r = await runCli(["rules", "explain", "judges_the_file", "fixture.ts"], { cwd: dir });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("fixture.ts  (file, L1)");
    expect(r.stdout).toContain("asks: Is this file one subject?");
    expect(r.stdout.match(/asks: /g)).toHaveLength(1);
  });

  test("an unknown rule names what the config does declare", async () => {
    const dir = setup();
    const r = await runCli(["rules", "explain", "no_such_rule", "fixture.ts"], { cwd: dir });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown rule 'no_such_rule'");
    expect(r.stderr).toContain("names_its_work");
  });
});
