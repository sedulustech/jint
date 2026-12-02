import { afterAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { mockDecisionsEnv, runCli } from "./helpers/cli.ts";
import { rmScratchTree, scratchDir } from "./helpers/dir.ts";
import { startMockDecisions } from "./helpers/mock-provider.ts";

// A run whose rule reads the language server: the rule's classify asks for the callers of the
// function it measures, so the run must start a real server, send positions, and put the answer in
// the state the classifier reads. Nothing here inspects the client directly.

const DIR = scratchDir("jint-lsp-rule");
afterAll(() => rmScratchTree(DIR));

const provider = startMockDecisions();
afterAll(() => provider.stop());

// The CLI spawns `tsc` from PATH; the repository's own binary stands in for an installed one.
const REPO_BIN = resolve(import.meta.dir, "../node_modules/.bin");
const ENV = {
  ...mockDecisionsEnv(provider.baseUrl),
  PATH: `${REPO_BIN}:${process.env.PATH ?? ""}`,
};

const CONFIG = `
import { defineConfig } from "jint:sdk";

export default defineConfig({
  input: "src",
  rules: { use: [{
    name: "callers_of_the_subject",
    target: "functions",
    classify: async (fn, ctx) => {
      const state = await ctx.relations.callers(fn);
      return {
        instructions: "Does the function in 'source' have at least one caller?",
        criteria: { true: "At least one caller.", false: "No caller." },
        state: { source: fn.source, callers: state.text },
      };
    },
    handle: { warn: { greater_than: 0.4 } },
  }] },
});
`;

const TSCONFIG = JSON.stringify({
  compilerOptions: {
    strict: true,
    module: "esnext",
    target: "esnext",
    moduleResolution: "bundler",
  },
  include: ["src"],
});

function project(): string {
  const dir = join(DIR, "project");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "tsconfig.json"), TSCONFIG);
  writeFileSync(join(dir, "jint.config.ts"), CONFIG);
  writeFileSync(
    join(dir, "src/date.ts"),
    "export function parseDate(text: string): Date { return new Date(text); }\n",
  );
  writeFileSync(
    join(dir, "src/report.ts"),
    'import { parseDate } from "./date";\n' +
      "export function formatReport(text: string): string {\n" +
      "  return parseDate(text).toISOString();\n" +
      "}\n",
  );
  return dir;
}

test("a rule reads the language server's answer inside a run", async () => {
  const dir = project();
  const r = await runCli(["run", "--config", "jint.config.ts", "--json"], {
    cwd: dir,
    env: ENV,
  });
  expect(r.code).toBe(0);
  // the caller names the server answered with reach the state the classifier is asked about
  const states = provider.requests.map((request) => JSON.stringify(request.state));
  const withParseDate = states.find((state) => state.includes("parseDate"));
  expect(withParseDate).toBeDefined();
  expect(withParseDate).toContain("formatReport");
  expect(withParseDate).toContain("CALLERS of parseDate");
  // the question the rule built travelled with that state
  const questions = provider.requests.flatMap((request) => request.questions);
  expect(questions.some((q) => String(q.instructions).includes("at least one caller"))).toBe(true);
}, 120_000);

test("a relative directory operand resolves the subject where the walk wrote it", async () => {
  project();
  // The walk writes element paths against the config's directory ("src/date.ts"); the server must
  // be asked about that same file, not about "src/src/date.ts".
  const r = await runCli(["run", "project/src", "--config", "project/jint.config.ts", "--json"], {
    cwd: DIR,
    env: ENV,
  });
  expect(r.stderr).not.toContain("RULE_FAILED");
  expect(r.stderr).not.toContain("ENOENT");
  expect(r.code).toBe(0);
  const states = provider.requests.map((request) => JSON.stringify(request.state));
  expect(states.some((state) => state.includes("CALLERS of parseDate (src/date.ts:1)"))).toBe(true);
}, 120_000);

test("a relative file operand resolves the subject as the caller wrote it", async () => {
  project();
  // A file operand keeps the text the caller typed, so the invocation's directory bases it.
  const r = await runCli(
    ["run", "project/src/date.ts", "--config", "project/jint.config.ts", "--json"],
    {
      cwd: DIR,
      env: ENV,
    },
  );
  expect(r.stderr).not.toContain("ENOENT");
  expect(r.code).toBe(0);
  const states = provider.requests.map((request) => JSON.stringify(request.state));
  expect(states.some((state) => state.includes("CALLERS of parseDate"))).toBe(true);
}, 120_000);
