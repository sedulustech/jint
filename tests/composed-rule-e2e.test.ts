import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mockDecisionsEnv, runCli } from "./helpers/cli.ts";
import { expectContract } from "./helpers/contract.ts";
import { rmScratchTree, scratchDir } from "./helpers/dir.ts";
import { startMockDecisions } from "./helpers/mock-provider.ts";

// A composed rule end-to-end: the fields are functions of the element, so no question, criteria or
// tier exists at load. The run composes them per element, checks the composition, and applies the
// tier that composition produced. The failure case pins the other half: a bad composition stops the
// run and names the subject, because a rule that cannot compose is a config defect.

const DIR = scratchDir("jint-composed-e2e");
afterAll(() => rmScratchTree(DIR));

const FIXTURE = ["export function alpha() {}", "", "export function beta() {}"].join("\n");

const COMPOSED_CONFIG = `
import { defineConfig } from "jint:sdk";
import { defineRule } from "jint:sdk";

const names_its_work = defineRule({
  name: "names_its_work",
  target: "functions",
  instructions: (fn) => \`Does \\\`\${fn.name}\\\` say what it does?\`,
  criteria: (fn) => ({
    true: \`\\\`\${fn.name}\\\` reads as a verb phrase.\`,
    false: \`\\\`\${fn.name}\\\` does not read as a verb phrase.\`,
  }),
  handle: { warn: { greater_than: 0.4 }, error: { greater_than: 0.8 } },
});

export default defineConfig({ input: "fixture.ts", rules: { use: [names_its_work] } });
`;

const MALFORMED_CONFIG = `
import { defineConfig } from "jint:sdk";
import { defineRule } from "jint:sdk";

const broken = defineRule({
  name: "broken_composition",
  target: "functions",
  // A field of the wrong type: the schema check happens where the value exists, not at load.
  instructions: () => 42,
  criteria: { true: "t", false: "f" },
  handle: { warn: { greater_than: 0.5 } },
});

export default defineConfig({ input: "fixture.ts", rules: { use: [broken] } });
`;

function setup(name: string, configSource: string): string {
  const dir = join(DIR, name);
  rmScratchTree(dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "fixture.ts"), FIXTURE);
  writeFileSync(join(dir, "jint.config.ts"), configSource);
  return dir;
}

const provider = startMockDecisions();
const MOCK_ENV = mockDecisionsEnv(provider.baseUrl);
afterAll(() => provider.stop());

async function runIn(dir: string) {
  return runCli(["run", "--config", "jint.config.ts", "--json"], {
    cwd: dir,
    env: MOCK_ENV,
  });
}

describe("cli: a composed rule end-to-end", () => {
  test("every field is built per function, and the composed tier decides the finding", async () => {
    const dir = setup("composed", COMPOSED_CONFIG);
    const r = await runIn(dir);
    const report = expectContract(r, { exit: 0, stdout: "json" });
    // one question per function, each naming the function it judges
    const asked = provider.requests.flatMap((request) =>
      request.questions.map((question) => String(question.instructions)),
    );
    expect(asked.some((text) => text.includes("`alpha`"))).toBe(true);
    expect(asked.some((text) => text.includes("`beta`"))).toBe(true);
    // the mock answers 0.8: the composed error tier (above 0.8 is error) is what fires
    const findings = report.findings.filter(
      (finding: Record<string, unknown>) => finding.rule === "names_its_work",
    );
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.every((finding: Record<string, unknown>) => finding.severity === "warn")).toBe(
      true,
    );
  });

  test("a composition that breaks the rule schema stops the run and names the rule", async () => {
    const dir = setup("malformed", MALFORMED_CONFIG);
    const r = await runIn(dir);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("broken_composition");
    expect(r.stderr).toContain("composed an invalid schema");
  });
});
