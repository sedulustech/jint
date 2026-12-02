import { describe, expect, jest, test } from "bun:test";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli, mockDecisionsEnv } from "./helpers/cli.ts";
import { scratchDir } from "./helpers/dir.ts";
import { startMockDecisions } from "./helpers/mock-provider.ts";

jest.setTimeout(60_000);

// run decompose end to end: a recorded reading is split mechanically, the rule's own claim is asked
// once per part in ONE call, and the parts come back ranked. The mock answers the level per part,
// so the ranking is the answers' order and nothing else.

const RULE = {
  name: "has_unexplained_branch",
  kind: "noul",
  target: "files",
  instructions: "Does any branch of this code drop the reason it failed?",
  criteria: {
    true: "A branch replaces a failure's cause with a message that keeps no detail.",
    false: "Every branch reports, chains or rethrows the cause it handled.",
  },
  handle: { error: { greater_than: 0.6 } },
};

/** Three indented blocks, the middle one the branch that drops its cause. */
const SOURCE = [
  "main() {",
  '  read -r commit < "${tmp}/COMMIT"',
  '  if [ -z "$commit" ]; then',
  '    echo "no commit" >&2',
  "    return 1",
  "  fi",
  '  ldd_out="$(ldd --version 2>&1)" || true',
  '  echo "$ldd_out" > /dev/null',
  "}",
  "",
].join("\n");

/** A scratch store holding one recorded reading of the rule. */
async function recordedRun() {
  const dir = scratchDir(`jint-decompose-${Math.random().toString(36).slice(2)}`);
  const config = join(dir, "jint.config.json");
  const source = join(dir, "install.sh");
  writeFileSync(config, JSON.stringify({ rules: { use: [RULE] } }));
  writeFileSync(source, SOURCE);
  const store = join(dir, "runs");
  const provider = startMockDecisions({ predicate: 0.9 });
  try {
    const run = await runCli(["run", source, "--config", config, "--json"], {
      env: { ...mockDecisionsEnv(provider.baseUrl), JINT_RUNS_DIR: store },
    });
    const report = JSON.parse(run.stdout);
    return {
      store,
      runId: readdirSync(store)[0]!,
      classificationId: report.classifications[0].id as string,
    };
  } finally {
    provider.stop();
  }
}

describe("jint run decompose", () => {
  test("asks the rule's claim once per part in one call, and ranks the answers", async () => {
    const { store, runId, classificationId } = await recordedRun();
    // part 3 is the branch that carries the defect (the `|| true` line); the others do not
    const provider = startMockDecisions({ level: 0, levelByQuestion: { q3: 1 } });
    try {
      const env = { ...mockDecisionsEnv(provider.baseUrl), JINT_RUNS_DIR: store };
      const r = await runCli(["run", "decompose", runId, classificationId, "--json"], { env });
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out.rule).toBe(RULE.name);
      expect(out.claim).toBe(RULE.instructions);
      expect(out.candidates.length).toBeGreaterThan(2);
      // the ranking is the answers': the part named p1 first, and nothing else at the top
      expect(out.candidates[0].span).toEqual({ start: 7, end: 7 });
      expect(out.candidates[0].text).toContain("|| true");
      expect(out.candidates[0].carries).toBe(0.8);
      // every other part carries the mock's residual share, well below the one that answers level 1
      expect(out.candidates[1].carries).toBeLessThan(0.1);
      // ONE request, one question per part
      expect(provider.requests).toHaveLength(1);
      expect(provider.requests[0]!.questions).toHaveLength(out.candidates.length);
      expect(provider.requests[0]!.questions[1]!.instructions).toContain(RULE.instructions);
    } finally {
      provider.stop();
    }
  });

  test("the human form prints the best parts with where they sit", async () => {
    const { store, runId, classificationId } = await recordedRun();
    const provider = startMockDecisions({ level: 0, levelByQuestion: { q3: 1 } });
    try {
      const env = { ...mockDecisionsEnv(provider.baseUrl), JINT_RUNS_DIR: store };
      const r = await runCli(["run", "decompose", runId, classificationId], { env });
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("L7-L7");
      expect(r.stdout).toContain("0.80");
      expect(r.stdout).toContain("ldd_out");
    } finally {
      provider.stop();
    }
  });

  test("usage errors exit 2: no id, an id the run does not hold", async () => {
    const { store, runId } = await recordedRun();
    const env = { ...mockDecisionsEnv("http://127.0.0.1:9"), JINT_RUNS_DIR: store };
    const noId = await runCli(["run", "decompose", runId], { env });
    expect(noId.code).toBe(2);
    expect(noId.stderr).toContain("jint run decompose takes");

    const unknown = await runCli(["run", "decompose", runId, "no-such-id"], { env });
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("no such classification");
  });
});
