import { describe, expect, jest, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COVERAGE_ACTION_MESSAGE } from "../packages/cli/src/output.ts";
import { capture } from "../packages/sdk/src/index.ts";
import { NO_KEY_ENV, runCli, CLI_SRC as CLI } from "./helpers/cli.ts";
import { scratchDir } from "./helpers/dir.ts";
import { LATER_RUN_ID, SEED_RUN_ID } from "./helpers/ui-serve.ts";

// The verb surface e2e: the spawned binary's capture and serve, and the flagship verb-resolution
// contract (a missing or unknown first positional is a loud usage error naming the fix). capture is
// pinned against the SDK's own output for the same input; serve is pinned on its ONE behavior -
// the store's UI over the newest run, held until SIGINT.

jest.setTimeout(60_000);

const FIXTURE = join(import.meta.dir, "fixtures", "sample-file.ts");

describe("cli verbs e2e — resolution: the first positional IS the command", () => {
  test("jint . is a usage error naming the jint run form (no implicit verb)", async () => {
    const r = await runCli(["."], { timeout: 60_000 });
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("'.' is not a verb");
    expect(r.stderr).toContain("use: jint run .");
  });

  test("bare jint asks for a verb, naming the three", async () => {
    const r = await runCli([], { timeout: 60_000 });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("a verb is required");
    expect(r.stderr).toContain("jint run");
    expect(r.stderr).toContain("jint ui serve");
    expect(r.stderr).toContain("jint capture <path>");
  });

  test("a flag the verb does not take: exit 2 naming the flag and the verb", async () => {
    const r = await runCli(["capture", FIXTURE, "--disable", "is_reused"], { timeout: 60_000 });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--disable does not apply to capture");
  });

  test("a directory named reclassify takes a ./ prefix: the word wins in run's slot", async () => {
    const dir = scratchDir(`jint-reserved-${Math.random().toString(36).slice(2)}`);
    const wordDir = join(dir, "reclassify");
    mkdirSync(wordDir, { recursive: true });
    writeFileSync(join(wordDir, "subject.ts"), "export const one = 1;\n");
    try {
      // the word is read as the word: no operands, so its own usage error
      const asWord = await runCli(["run", "reclassify"], { cwd: dir, timeout: 60_000 });
      expect(asWord.code).toBe(2);
      expect(asWord.stderr).toContain("jint run reclassify takes");
      // a path of that name is written out, and then it is a path like any other: the run starts,
      // and with no key it stops at the auth pre-flight instead of at a usage error
      const asPath = await runCli(["run", "./reclassify", "--json"], {
        cwd: dir,
        env: NO_KEY_ENV,
        timeout: 60_000,
      });
      expect(asPath.stderr).not.toContain("jint run reclassify takes");
      // it got as far as looking for a config, which is what a run does with an input
      expect(asPath.stderr).toContain("no jint config found");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a bare '-' anywhere in run's operands names the input-noun forms", async () => {
    const r = await runCli(["run", "diff", "-"], { timeout: 60_000 });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("bare '-' is undeclared");
    expect(r.stderr).toContain("jint run str -");
    expect(r.stderr).toContain("jint run paths -");
  });
});

describe("cli verbs e2e — capture through the spawned binary", () => {
  test("capture over a fixture with --json: byte shape matches the SDK capture() elements", async () => {
    const r = await runCli(["capture", FIXTURE, "--json"], { timeout: 60_000 });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    // the CLI is a thin print: the document's elements ARE the SDK's CapturedElement array for
    // the same target - same walk, same grammar, same spans
    expect(JSON.parse(r.stdout)).toEqual({ elements: await capture(FIXTURE) });
  });

  test("capture lines: one line per element, pipe-clean (single file: no input column)", async () => {
    const r = await runCli(["capture", FIXTURE], { timeout: 60_000 });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    const lines = r.stdout.trimEnd().split("\n");
    expect(lines.length).toBe((await capture(FIXTURE)).length);
    for (const line of lines) {
      // grammar kind L<start>-L<end> name|'-' - the span keeps both lines for a stable column
      expect(line).toMatch(
        /^(typescript|tsx|python|markdown|php|go|cpp|c|css) \S+ L\d+-L\d+ (\S+.*|-)$/,
      );
    }
  });

  // the input column appears exactly when the run covers more than one file. A scratch tree: the
  // fixture dirs hold uncovered extensions - Makefile, .txt - which a DIR run skips with the
  // coverage note, while an explicit FILE fails loud MISSING_GRAMMAR.
  test("capture over a dir covering more than one file: every line carries the input column", async () => {
    const dir = scratchDir("jint-capture-multi");
    writeFileSync(join(dir, "one.ts"), "function one() {}\n");
    writeFileSync(join(dir, "two.ts"), "function two(x: number) {\n  return x;\n}\n");
    const r = await runCli(["capture", dir], { timeout: 60_000 });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    const lines = r.stdout.trimEnd().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(2); // one element per file is enough; the input set proves both contributed
    const inputs = new Set<string>();
    for (const line of lines) {
      const cols = line.split(" ");
      expect(cols).toHaveLength(5); // grammar kind span name input
      expect(cols[2]).toMatch(/^L\d+-L\d+$/);
      inputs.add(cols[4]!);
    }
    expect([...inputs].sort()).toEqual(["one.ts", "two.ts"]);
  });

  test("capture over a dir holding an unclaimable file: exit 0, elements on stdout, one note on stderr", async () => {
    const dir = scratchDir("jint-capture-sweep");
    writeFileSync(join(dir, "one.ts"), "function one() {}\n");
    writeFileSync(join(dir, "data.ini"), "a = 1\n");
    // cwd INSIDE the scratch dir: capture loads the config scope now, and the repo root's own
    // config (defaults.include: **/*.ts) would filter the .ini out before the walk - the sweep note this
    // test pins only fires where no config scoping removes the stray first
    const r = await runCli(["capture", dir], { cwd: dir, timeout: 60_000 });
    // the strays never kill the run: the claimed file's elements are the payload (exit 0)
    expect(r.code).toBe(0);
    // one CLAIMED file only (the stray never reaches extraction), so the line keeps the
    // single-file shape - no input column
    expect(r.stdout.trimEnd()).toBe("typescript function L1-L1 one");
    // the folded skip line rides stderr in the emitter's note voice; stdout stays pipe-clean.
    // The input accounting's human mirror rides the SAME stderr (the MISSING_GRAMMAR drop is
    // counted there): two notes, one per concern - coverage vocabulary, file accounting.
    expect(r.stderr).toBe(
      "jint: note: input: 1 of 2 files (skipped: MISSING_GRAMMAR 1)\n" +
        `jint: note: not parsed (no grammar): .ini - ${COVERAGE_ACTION_MESSAGE}\n`,
    );
  });

  test("capture --queries with a foreign grammar's .scm: loud exit 2 naming both grammars", async () => {
    const dir = scratchDir("jint-capture-cross");
    writeFileSync(join(dir, "code.ts"), "// one comment\nfunction f() {}\n");
    const cssScm = join(
      import.meta.dir,
      "..",
      "packages",
      "sdk",
      "src",
      "core",
      "grammars",
      "embedded",
      "css",
      "queries.scm",
    );
    const r = await runCli(["capture", join(dir, "code.ts"), "--queries", cssScm], {
      timeout: 60_000,
    });
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("is byte-identical to the registered queries.scm of css");
    expect(r.stderr).toContain("not typescript");
  });
});

describe("cli verbs e2e — serve: the store's UI, held", () => {
  // a seeded store (one request-bearing run dir) and a scratch UI dist: serve needs both
  const store = scratchDir("jint-serve-store");
  const seeded = join(store, SEED_RUN_ID);
  mkdirSync(seeded, { recursive: true });
  writeFileSync(join(seeded, "1700000000001-files.json"), "{}");
  writeFileSync(join(seeded, "report.json"), "{}");
  const dist = scratchDir("jint-serve-dist");
  writeFileSync(join(dist, "index.html"), "<html><body>jint ui</body></html>");
  const SERVE_ENV = { JINT_RUNS_DIR: store, JINT_UI_DIST: dist };

  test("no runs in the store: loud exit 2 naming the store", async () => {
    const empty = scratchDir("jint-serve-empty");
    const r = await runCli(["ui", "serve"], {
      env: { ...SERVE_ENV, JINT_RUNS_DIR: empty },
      timeout: 60_000,
    });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(`no runs in the store (${empty})`);
    expect(r.stderr).toContain("jint run records one");
    expect(r.stdout).toBe("");
  });

  test("list names the newest runs first, as many as --last asks", async () => {
    mkdirSync(join(store, LATER_RUN_ID), { recursive: true });
    writeFileSync(join(store, LATER_RUN_ID, "1700000000002-files.json"), "{}");
    writeFileSync(join(store, LATER_RUN_ID, "report.json"), "{}");
    const r = await runCli(["runs", "list", "--last", "1"], { env: SERVE_ENV, timeout: 60_000 });
    expect(r.code).toBe(0);
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
    expect(r.stdout).toStartWith(`${LATER_RUN_ID}  `);
    // no server holds this store: the run still lists, and stderr says how to open it
    expect(r.stderr).toContain("jint ui serve opens it");
    const json = await runCli(["runs", "list", "--json"], { env: SERVE_ENV, timeout: 60_000 });
    expect(json.code).toBe(0);
    const runs = JSON.parse(json.stdout) as { id: string }[];
    expect(runs.map((run) => run.id)).toEqual([LATER_RUN_ID, SEED_RUN_ID]);
  });

  test("list: an empty store or a --last below 1 is exit 2", async () => {
    const empty = scratchDir("jint-show-empty");
    const none = await runCli(["runs", "list"], {
      env: { ...SERVE_ENV, JINT_RUNS_DIR: empty },
      timeout: 60_000,
    });
    expect(none.code).toBe(2);
    expect(none.stderr).toContain(`no runs in the store (${empty})`);
    const zero = await runCli(["runs", "list", "--last", "0"], { env: SERVE_ENV, timeout: 60_000 });
    expect(zero.code).toBe(2);
    expect(zero.stderr).toContain("--last must be a whole number of 1 or more");
  });

  test("any argument is a usage error: serve takes none", async () => {
    const r = await runCli(["ui", "serve", "1700000000001"], { env: SERVE_ENV, timeout: 60_000 });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("jint ui takes: serve");
  });

  test("no-hold gate: the url line on stderr, exit 0, no deep link", async () => {
    const r = await runCli(["ui", "serve"], {
      env: { ...SERVE_ENV, JINT_UI_NO_HOLD: "1" },
      timeout: 60_000,
    });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("jint: ui -> http://127.0.0.1:");
    expect(r.stderr).not.toContain("/runs/");
  });

  // The held path, for real: no NO_HOLD gate — spawn, wait for the url line, prove the printed
  // URL actually serves the store behind it (the page renders; the API lists the seeded run),
  // then SIGINT and require exit 0 (the hold is just the viewer leaving). Import-side spawn
  // because runCli drains both pipes to EOF, which never comes while the server holds.
  test("held serve: the printed url serves the store's runs; SIGINT exits 0", async () => {
    const proc = Bun.spawn(["bun", CLI, "ui", "serve"], {
      cwd: join(import.meta.dir, ".."),
      stdout: "ignore",
      stderr: "pipe",
      stdin: "ignore",
      env: { ...process.env, ...SERVE_ENV },
    });
    try {
      const decoder = new TextDecoder();
      const reader = proc.stderr.getReader();
      let stderrText = "";
      let url: string | undefined;
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const { done, value } = await reader.read();
        if (done) break;
        stderrText += decoder.decode(value);
        url = /jint: ui -> (\S+)/.exec(stderrText)?.[1];
        if (url !== undefined) break;
      }
      expect(url).toBeDefined();
      // base url only: the app opens the store's newest run first, no route coupling
      expect(url).not.toContain("/runs/");
      const page = await fetch(url!);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("jint ui");
      const api = (await (await fetch(new URL("/api/runs", url))).json()) as {
        runs: { id: string }[];
      };
      expect(api.runs.map((run) => run.id)).toContain(SEED_RUN_ID);
      proc.kill("SIGINT");
      expect(await proc.exited).toBe(0);
    } finally {
      proc.kill();
    }
  });
});

describe("cli verbs e2e - runs show: one classification's recorded request", () => {
  const store = scratchDir("jint-runs-show");
  const run = join(store, SEED_RUN_ID);
  mkdirSync(run, { recursive: true });
  // the record the run wrote for one file-tier reading: the state the model read, and its answer
  const record = {
    ts: "2026-01-01T00:00:00.000Z",
    url: "https://example.test/v1/decisions",
    path: "code.ts",
    kind: "files",
    status: 200,
    request: {
      state: { path: "code.ts", content: "function a() { return 1; }" },
      questions: { "is_greppable in code.ts": { type: "predicate", instructions: "greppable?" } },
    },
    response: { answers: { "is_greppable in code.ts": { probability: 0.9 } } },
  };
  writeFileSync(join(run, "1700000000001-files-code.ts.json"), JSON.stringify(record));
  writeFileSync(
    join(run, "report.json"),
    JSON.stringify({
      classifications: [{ id: "3f9c1b", rule: "is_greppable", input: "code.ts", value: 0.9 }],
    }),
  );
  const env = { JINT_RUNS_DIR: store };

  test("prints the state the model read, and the answer it gave", async () => {
    const r = await runCli(["runs", "show", SEED_RUN_ID, "3f9c1b"], { env, timeout: 60_000 });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`run    ${SEED_RUN_ID}`);
    expect(r.stdout).toContain("rule   is_greppable");
    expect(r.stdout).toContain("input  code.ts");
    expect(r.stdout).toContain('"content": "function a() { return 1; }"');
    expect(r.stdout).toContain('"probability": 0.9');
  });

  test("--json prints the record whole", async () => {
    const r = await runCli(["runs", "show", SEED_RUN_ID, "3f9c1b", "--json"], {
      env,
      timeout: 60_000,
    });
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout) as {
      classification: { id: string; rule: string; input: string };
      request: { state: { content: string } };
    };
    expect(parsed.classification).toEqual({
      id: "3f9c1b",
      rule: "is_greppable",
      input: "code.ts",
    });
    expect(parsed.request.state.content).toBe("function a() { return 1; }");
  });

  test("an unknown classification or an unknown word is exit 2 naming the form", async () => {
    const missing = await runCli(["runs", "show", SEED_RUN_ID, "nope"], { env, timeout: 60_000 });
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("no classification nope");
    const word = await runCli(["runs", "delete"], { env, timeout: 60_000 });
    expect(word.code).toBe(2);
    expect(word.stderr).toContain("jint runs takes: list, or show <run> <classification>");
  });
});

describe("cli verbs e2e - skills export", () => {
  test("writes every skill under the path and names each file on stdout", async () => {
    const dir = scratchDir("skills-export");
    try {
      const r = await runCli(["skills", "export", dir]);
      expect(r.code).toBe(0);
      for (const file of [
        "writing-rules/SKILL.md",
        "following-rule-results/SKILL.md",
        "propose-rules/SKILL.md",
      ]) {
        expect(existsSync(join(dir, file))).toBe(true);
        expect(r.stdout).toContain(join(dir, file));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missing path or another action is a usage error naming the form", async () => {
    for (const args of [["skills"], ["skills", "export"], ["skills", "import", "x"]]) {
      const r = await runCli(args);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("jint skills takes: export <path>");
    }
  });
});

describe("cli verbs e2e - a grammar dir that extends the embedded queries", () => {
  const dir = scratchDir("extends-grammars");
  const source = join(dir, "main.py");
  const run = (queries: string) => {
    mkdirSync(join(dir, "python"), { recursive: true });
    writeFileSync(join(dir, "python", "extensions.json"), '[".py"]');
    writeFileSync(join(dir, "python", "queries.scm"), queries);
    writeFileSync(
      source,
      "import sys\n\ndef helper(x):\n    return x\n\nfor line in sys.stdin:\n    helper(line)\n",
    );
    return runCli(["capture", source], { env: { JINT_GRAMMAR_DIR: dir } });
  };

  test("an extension adds a capture and keeps the grammar's own", async () => {
    const r = await run(
      '; extends\n(module (for_statement) @statement_group (#set! "capture.statement_group.definition" "true")) ; @priority\n',
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("python function");
    expect(r.stdout).toContain("python import");
    expect(r.stdout).toContain("python statement_group");
  });

  test("an extension overrides a capture of the grammar's own", async () => {
    const r = await run(
      "; extends\n(function_definition name: (identifier) @name) @binding ; @priority\n",
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("python binding");
    expect(r.stdout).not.toContain("python function");
  });

  test("without the first line, the file replaces the grammar's own queries", async () => {
    const r = await run(
      '(module (for_statement) @statement_group (#set! "capture.statement_group.definition" "true"))\n',
    );
    expect(r.stdout).toContain("python statement_group");
    expect(r.stdout).not.toContain("python function");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("cli verbs e2e - docs", () => {
  test("no name lists the docs with their descriptions", async () => {
    const r = await runCli(["docs"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("config  ");
    expect(r.stdout).toContain("reference/cli  ");
  });

  test("a name prints that doc without its front matter", async () => {
    const r = await runCli(["docs", "reference/cli"]);
    expect(r.code).toBe(0);
    expect(r.stdout.startsWith("# ")).toBe(true);
    expect(r.stdout).not.toContain("sidebar:");
  });

  test("an unknown name, or two names, is a usage error", async () => {
    const unknown = await runCli(["docs", "nope"]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("no doc named nope");
    const two = await runCli(["docs", "config", "targets"]);
    expect(two.code).toBe(2);
  });
});
