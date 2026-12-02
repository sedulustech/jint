import { describe, test, jest, expect, afterAll } from "bun:test";
import { runCli, mockDecisionsEnv } from "./helpers/cli.ts";
import { expectContract } from "./helpers/contract.ts";
import { startMockDecisions } from "./helpers/mock-provider.ts";

// every test here spawns CLI processes: the per-test timeout matches the spawn ceiling
// (60s), so the framework clock cannot undercut a healthy run on a slow runner
jest.setTimeout(60_000);

// Piped-stdin subjects: the kind is DECLARED by a noun — the str noun carries one str subject, the
// paths noun a path list. The provider adapter is pointed at a local mock of POST /v1/decisions so the
// runs classify for real.

const SNIPPET = [
  "export function add(a: number, b: number): number {",
  "  return a + b;",
  "}",
].join("\n");

/** The shared mock of the Decisions API; requests[] pins the exact request bytes per test. */
const provider = startMockDecisions();

const MOCK_ENV = mockDecisionsEnv(provider.baseUrl);

async function runWithStdin(
  stdin: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  // Async spawn: the mock provider server lives in THIS process — a synchronous wait would block
  // its event loop and the child would hang waiting for answers.
  return runCli(args, { env: { ...MOCK_ENV, ...env }, stdin });
}

afterAll(() => provider.stop());

/** Rules-only-or-input probe config in a temp dir; returns the path. */
async function writeProbeConfig(config: Record<string, unknown>): Promise<string> {
  const path = `/tmp/jint-probe-config-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
  await Bun.write(path, JSON.stringify({ rules: { use: ["is_greppable"] }, ...config }));
  return path;
}

describe("cli: the declared path-list read (jint paths -) fails loud, with named codes", () => {
  test("binary stdin (invalid UTF-8) is LIST_UNREADABLE, exit 2 — never sniffed, never silent", async () => {
    const proc = await runCli(["run", "paths", "-"], {
      stdin: new Uint8Array([115, 114, 99, 47, 97, 46, 116, 115, 10, 255, 254]),
    });
    expect(proc.code).toBe(2);
    expect(proc.stderr).toContain("LIST_UNREADABLE");
    expect(proc.stderr).toContain("not UTF-8 text");
  });

  test("NUL bytes (git -z output) are LIST_UNREADABLE, exit 2", async () => {
    const proc = await runCli(["run", "paths", "-"], {
      stdin: new TextEncoder().encode("src/a.ts\0src/b.ts"),
    });
    expect(proc.code).toBe(2);
    expect(proc.stderr).toContain("LIST_UNREADABLE");
    expect(proc.stderr).toContain("NUL-separated");
  });

  test("an EMPTY list is LIST_EMPTY, exit 2 — distinguishable from an unreadable one", async () => {
    const proc = await runCli(["run", "paths", "-"], {
      stdin: "",
      env: mockDecisionsEnv("http://127.0.0.1:1"),
    });
    expect(proc.code).toBe(2);
    expect(proc.stderr).toContain("LIST_EMPTY");
    expect(proc.stderr).toContain("empty list");
  });

  test("an entry that would need interpreting is LIST_ENTRY_INVALID, exit 2", async () => {
    const proc = await runCli(["run", "paths", "-"], {
      stdin: "src/\n",
      env: mockDecisionsEnv("http://127.0.0.1:1"),
    });
    expect(proc.code).toBe(2);
    expect(proc.stderr).toContain("LIST_ENTRY_INVALID");
    expect(proc.stderr).toContain("a list names files");
  });
});

describe("cli: piped stdin str subject", async () => {
  test("snippet | jint --json: parses, classifications present", async () => {
    const r = await runWithStdin(SNIPPET, [
      "run",
      "str",
      "-",
      "--json",
      "--rule",
      "will_comment_drift",
    ]);
    expect([0, 1]).toContain(r.code); // findings decide; the run itself classified
    const report = JSON.parse(r.stdout);
    expect(report.classifications.length).toBeGreaterThan(0);
    expect(report.classifications[0]!.input).toBe("str:stdin");
  });

  test("a declared language gives the str an inventory, so an element rule routes it", async () => {
    const before = provider.requests.length;
    const r = await runWithStdin(SNIPPET, [
      "run",
      "--json",
      "--language",
      "typescript",
      "--rule",
      "is_function_srp",
      "str",
      "-",
    ]); /* flags around the noun are equivalent */
    expect(r.code).toBeLessThan(2);
    const report = JSON.parse(r.stdout);
    // the language names the grammar, so the str walks and the target routes its element
    expect(report.classifications.length).toBeGreaterThan(0);
    expect(
      report.classifications.every(
        (m: { element?: { kind?: string } }) => m.element?.kind === "function",
      ),
    ).toBe(true);
    // an element of the str subject is addressed the way a file element is: path#id
    expect(
      report.classifications.every((m: { input: string }) => m.input.startsWith("str:stdin#")),
    ).toBe(true);
    // each request carries the element's own source, never the whole snippet as content
    const seen = provider.requests.slice(before);
    expect(seen.length).toBeGreaterThan(0);
    for (const body of seen) {
      expect(body.state.source).toBe(SNIPPET);
      expect(body.state.content).toBeUndefined();
      expect(body.state.path).toBeUndefined(); // no rule here includes the path
    }
  });

  test("default raw-line stdout: clean run prints nothing on stdout, totals on stderr", async () => {
    const r = await runWithStdin(SNIPPET, ["run", "str", "-", "--rule", "is_greppable"]);
    // the str subject is its own inventory: classified whole, nothing failed, mock reading clean
    expectContract(r, { exit: 0, stdout: "lines" });
    expect(r.stdout).toBe(""); // clean run: no findings, no lines
    expect(r.stderr).toContain("jint: 0 problems (0 errors, 0 warnings)");
    // recording is always on; JINT_RUNS_DIR points at the harness scratch store, so the notice is present
    expect(r.stderr).toContain("requests ->");
    expect(r.stdout + r.stderr).not.toContain("WALK_FAILED");
  });

  test("config-only non-TTY: empty piped stdin falls through to config.input (no stdin read)", async () => {
    const configPath = await writeProbeConfig({ input: "tests/fixtures/sample-file.ts" });
    // stdin is piped but EMPTY: must not hard-error, must classify config.input
    const r = await runWithStdin("", [
      "run",
      "--config",
      configPath,
      "--json",
      "--rule",
      "is_greppable",
    ]);
    expect(r.code).toBeLessThan(2);
    const report = JSON.parse(r.stdout);
    const inputs = report.classifications.map((m: { input: string }) => m.input);
    expect(inputs.length).toBeGreaterThan(0);
    expect(inputs.every((i: string) => i.startsWith("tests/fixtures/sample-file.ts"))).toBe(true);
  });

  test("flags override config.input", async () => {
    const configPath = await writeProbeConfig({ input: "tests/fixtures/sample-file.ts" });
    const r = await runWithStdin("", [
      "run",
      "--config",
      configPath,
      "--json",
      "--rule",
      "is_greppable",
      "tests/fixtures/sample-dir/good.ts",
    ]); // a positional path overrides config.input
    expect(r.code).toBeLessThan(2);
    const report = JSON.parse(r.stdout);
    const inputs = report.classifications.map((m: { input: string }) => m.input);
    expect(inputs.length).toBeGreaterThan(0);
    expect(inputs.every((i: string) => i.startsWith("tests/fixtures/sample-dir/good.ts"))).toBe(
      true,
    );
  });

  test("stdin beats config.input: piped snippet classifies as the str subject, config ignored", async () => {
    const configPath = await writeProbeConfig({ input: "tests/fixtures/sample-file.ts" });
    const r = await runWithStdin(SNIPPET, [
      "run",
      "str",
      "-",
      "--config",
      configPath,
      "--json",
      "--rule",
      "is_greppable",
    ]);
    expect(r.code).toBeLessThan(2); // classified whole; nothing failed to map
    const report = JSON.parse(r.stdout);
    const inputs = report.classifications.map((m: { input: string }) => m.input);
    expect(inputs).toEqual(["str:stdin"]); // the stdin str subject, not the config file
  });

  test("jint paths - reads the stdin path list (never a str snippet)", async () => {
    const r = await runWithStdin("tests/fixtures/sample-file.ts\n", [
      "run",
      "paths",
      "-",
      "--json",
      "--rule",
      "is_greppable",
      "--unscoped",
    ]);
    expect(r.code).toBe(0); // the mock provider classifies the listed file cleanly
    const report = JSON.parse(r.stdout);
    const allInputs = [
      ...report.classifications.map((m: { input: string }) => m.input),
      ...report.errors.map((e: { input: string }) => e.input),
    ];
    // the list selected the subject; stdin was NOT treated as a str snippet named str:stdin
    expect(allInputs).not.toContain("str:stdin");
    expect(allInputs.length).toBeGreaterThan(0);
  });

  test("unknown --language: usage error, exit 2, names the language and the remedy", async () => {
    const r = await runWithStdin(SNIPPET, ["run", "str", "-", "--json", "--language", "klingon"]);
    // exit-code contract: unknown language is usage/config, before any input is touched
    expectContract(r, {
      exit: 2,
      // same shape as the SDK's unknown-language throws: message, capped valid list, code
      stderr: [
        "unknown language 'klingon'",
        "valid: typescript, tsx, python, markdown, php, go ...",
        "[MISSING_GRAMMAR]",
      ],
      stdout: "empty",
    });
  });

  test("jint str <existing-path> is rejected: the payload is always '-', never a path", async () => {
    const r = await runWithStdin("", [
      "run",
      "str",
      "tests/fixtures/sample-file.ts",
      "--json",
      "--rule",
      "is_greppable",
    ]);
    expectContract(r, {
      exit: 2,
      stderr: ["is not a payload", "jint run str -"],
      stdout: "empty",
    });
  });

  test("the request body carries the real stdin content and the question, and no path", async () => {
    const before = provider.requests.length;
    const r = await runWithStdin(SNIPPET, [
      "run",
      "str",
      "-",
      "--json",
      "--rule",
      "is_greppable",
      "--language",
      "typescript",
    ]);
    expect(r.code).toBeLessThan(2);
    const seen = provider.requests.slice(before);
    expect(seen.length).toBeGreaterThan(0);
    const body = seen[seen.length - 1]!;
    const state = body.state;
    expect(state.source).toBe(SNIPPET); // the element's source, never the arg string
    expect(state.content).toBeUndefined(); // a walked str states an element, not a whole subject
    expect(state.path).toBeUndefined(); // is_greppable does not include the path
    expect(body.questions).toHaveLength(1);
    expect(body.questions[0]).toMatchObject({ type: "predicate", name: "q0" });
  });

  test("no --language: the str subject classifies whole, zero errors, clean exit", async () => {
    // is_greppable alone: one file-stage classification, mock 0.8 is clean under its high-good
    // handle (warn 0.75 / error 0.6); a WALK_FAILED would exit 3
    const r = await runWithStdin(SNIPPET, ["run", "str", "-", "--json", "--rule", "is_greppable"]);
    const report = JSON.parse(r.stdout);
    expect(report.classifications.length).toBeGreaterThan(0); // it classified
    expect(
      report.classifications.every(
        (m: { element?: { kind?: string } }) => m.element?.kind === "file",
      ),
    ).toBe(true);
    expect(report.classifications.every((m: { input: string }) => m.input === "str:stdin")).toBe(
      true,
    );
    expect(report.errors).toEqual([]); // the WALK_FAILED + --language remedy never fires for str
    expect(r.stderr).not.toContain("WALK_FAILED");
    expect(r.code).toBe(0);
  });

  test("str - with a files-target config rule measures deterministically (20/20 spawns)", async () => {
    // a files-target config rule must not route the str subject through grammar mapping (that is
    // WALK_FAILED, exit 3): the rule's target is not the input kind. 20 identical spawns must all
    // measure the piped text.
    const configPath = await writeProbeConfig({
      rules: {
        exclude: [],
        use: [
          {
            name: "is_noul_documented",
            instructions: "Does the subject document the noul value?",
            criteria: { true: "documents a noul value", false: "it does not" },
            target: "files",
            handle: { warn: { greater_than: 0.5 }, error: { greater_than: 0.7 } },
          },
        ],
      },
    });
    const before = provider.requests.length;
    const MSG = "- **noul** - the number the model returns per question";
    const runs = await Promise.all(
      Array.from({ length: 20 }, () =>
        runWithStdin(MSG, ["run", "str", "-", "--config", configPath, "--json"]),
      ),
    ); // concurrent: 20 identical spawns must ALL measure; order of the requests is irrelevant
    for (const r of runs) {
      expect(r.code).toBeLessThan(2);
      const report = JSON.parse(r.stdout);
      expect(report.errors).toEqual([]);
      expect(report.classifications).toHaveLength(1);
      expect(report.classifications[0]!.input).toBe("str:stdin");
      expect(report.classifications[0]!.rule).toBe("is_noul_documented");
    }
    // one whole-subject call per spawn, each carrying the exact piped text as the state
    const seen = provider.requests.slice(before);
    expect(seen).toHaveLength(20);
    for (const body of seen) {
      expect(body.state.content).toBe("- **noul** - the number the model returns per question");
      expect(body.state.path).toBeUndefined(); // the rule does not include the path
      expect(String(body.questions[0]!.instructions)).toContain("document the noul value");
    }
  });

  test("a declared language walks the str, so a paragraph target measures one element per paragraph", async () => {
    const configPath = await writeProbeConfig({
      rules: {
        exclude: [],
        use: [
          {
            name: "is_paragraph_documented",
            instructions: "Does this paragraph define its term?",
            criteria: { true: "defines the term", false: "does not" },
            target: "markdown:paragraph",
            handle: { error: { greater_than: 0.6 } },
          },
        ],
      },
    });
    const TEXT = "First paragraph.\n\nSecond paragraph.";
    const r = await runWithStdin(TEXT, [
      "run",
      "str",
      "-",
      "--config",
      configPath,
      "--language",
      "markdown",
      "--json",
    ]);
    expect(r.code).toBeLessThan(2);
    const report = JSON.parse(r.stdout);
    // one element per paragraph, each with a line span into the piped text
    expect(report.classifications).toHaveLength(2);
    expect(
      report.classifications.map(
        (m: { element: { kind: string; span: { start: { line: number } } } }) => [
          m.element.kind,
          m.element.span.start.line,
        ],
      ),
    ).toEqual([
      ["paragraph", 1],
      ["paragraph", 3],
    ]);
    expect(report.errors).toEqual([]);
  });

  test("JINT_RUNS_DIR points the always-on recording at the override dir for the str path, with the notice", async () => {
    const dumpDir = `/tmp/jint-dump-e2e-${Date.now()}`;
    const r = await runWithStdin(SNIPPET, ["run", "str", "-", "--json", "--rule", "is_greppable"], {
      JINT_RUNS_DIR: dumpDir,
    });
    expect(r.code).toBeLessThan(2); // classified whole; nothing failed to map
    const captures = [...new Bun.Glob("**/*.json").scanSync({ cwd: dumpDir })].filter(
      (f) => !f.endsWith("report.json") && !f.endsWith("manifest.json"),
    ); // report/manifest.json are the run's own metadata, not captures
    expect(captures.length).toBeGreaterThan(0);
    const capture = JSON.parse(await Bun.file(`${dumpDir}/${captures[0]}`).text());
    expect(capture.request.input[0].content[0].data.content).toBe(SNIPPET);
    expect(r.stderr).toContain("requests ->");
    expect(r.stderr).toContain(dumpDir);
  });
});

// Undeclared stdin is never read: only the str and paths nouns read it. A pipe can stay open
// forever (CI steps, editors, agents spawning jint), so a read there would hang the run.
describe("cli: undeclared stdin is never read", () => {
  test.concurrent("a held-open pipe does not block a config-only run", async () => {
    // the kill ceiling turns a hang into a failure instead of a stuck suite
    const r = await runCli(["run", "--dry-run"], { stdin: { open: true }, timeout: 10_000 });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("jint: measuring with");
  });

  test.concurrent("a redirected non-empty file without a noun is a usage error", async () => {
    const path = `/tmp/jint-undeclared-stdin-${process.pid}.ts`;
    await Bun.write(path, SNIPPET);
    const r = await runCli(["run", "--dry-run"], { stdin: { file: path }, timeout: 10_000 });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("jint run str -");
  });
});
