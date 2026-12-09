import { afterAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { runCli } from "./helpers/cli.ts";
import { rmScratchTree, scratchDir } from "./helpers/dir.ts";

// `jint relations` asks the language server one question about one place. The CLI spawns `tsc` from
// PATH, so the repository's own binary stands in for an installed one.

const DIR = scratchDir("jint-relations-verb");
afterAll(() => rmScratchTree(DIR));

const REPO_BIN = resolve(import.meta.dir, "../node_modules/.bin");
const ENV = { ...process.env, PATH: `${REPO_BIN}:${process.env.PATH ?? ""}` };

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
  writeFileSync(
    join(dir, "jint.config.ts"),
    'import { defineConfig } from "jint:sdk";\n\nexport default defineConfig({ input: "src", rules: { use: [] } });\n',
  );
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
  writeFileSync(
    join(dir, "src/range.ts"),
    'import { parseDate } from "./date";\n' +
      "export function parseRange(a: string, b: string): [Date, Date] {\n" +
      "  return [parseDate(a), parseDate(b)];\n" +
      "}\n",
  );
  return dir;
}

test("the verb prints the callers the server named", async () => {
  const dir = project();
  const r = await runCli(["relations", "callers", "src/date.ts@L1"], { cwd: dir, env: ENV });
  expect(r.code).toBe(0);
  expect(r.stdout).toContain("CALLERS of parseDate (src/date.ts:1)");
  expect(r.stdout).toContain("src/report.ts:3");
  expect(r.stdout).toContain("formatReport");
}, 120_000);

test("--json prints the answer's state", async () => {
  const dir = project();
  const r = await runCli(["relations", "callers", "src/date.ts@L1", "--json"], {
    cwd: dir,
    env: ENV,
  });
  expect(r.code).toBe(0);
  const state = JSON.parse(r.stdout) as {
    status: string;
    subject: { name: string };
    edges: { from: { path: string; name: string } }[];
  };
  expect(state.status).toBe("complete");
  expect(state.subject.name).toBe("parseDate");
  const format = state.edges.find((edge) => edge.from.name === "formatReport");
  expect(format?.from.path).toBe("src/report.ts");
}, 120_000);

test("an edge names the caller's declaration and every place it calls", async () => {
  const dir = project();
  const r = await runCli(["relations", "callers", "src/date.ts@L1", "--json"], {
    cwd: dir,
    env: ENV,
  });
  expect(r.code).toBe(0);
  const state = JSON.parse(r.stdout) as {
    edges: {
      from: { name: string; span: { start: { line: number } } };
      spans: { start: { line: number } }[];
    }[];
  };
  const range = state.edges.find((edge) => edge.from.name === "parseRange");
  // The caller is a symbol, so its span is where it is declared.
  expect(range?.from.span.start.line).toBe(2);
  // The places are what the caller's body does: two calls on one line.
  expect(range?.spans.length).toBe(2);
  for (const span of range?.spans ?? []) expect(span.start.line).toBe(3);
}, 120_000);

test("a path outside the project keeps its absolute form", async () => {
  const dir = project();
  const r = await runCli(["relations", "callees", "src/report.ts@L2", "--json"], {
    cwd: dir,
    env: ENV,
  });
  expect(r.code).toBe(0);
  const state = JSON.parse(r.stdout) as { edges: { to: { path: string } }[] };
  const outside = state.edges.filter((edge) => !edge.to.path.startsWith("src/"));
  expect(outside.length).toBeGreaterThan(0);
  for (const edge of outside) expect(isAbsolute(edge.to.path)).toBe(true);
}, 120_000);

test("a line no element spans names the reason and exits unusable", async () => {
  const dir = project();
  const r = await runCli(["relations", "callers", "src/date.ts@L99"], { cwd: dir, env: ENV });
  expect(r.code).toBe(2);
  expect(r.stderr).toContain("no element spans src/date.ts:99");
}, 120_000);
