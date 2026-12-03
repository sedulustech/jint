import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import {
  finishRun,
  inCall,
  recordCacheHit,
  recordingFetch,
  runRecord,
  setupRun,
  writeRun,
  type Run,
} from "./debug.ts";
import { runIdStartMs } from "./run-id.ts";

const DIR = "tmp/provider-record-test";
/** RunsBase() resolves the store to an absolute path. */
const ABS = resolve(DIR);

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

function listRequests(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory())
      out.push(...listRequests(`${dir}/${entry.name}`).map((f) => `${entry.name}/${f}`));
    else out.push(entry.name);
  }
  return out.sort();
}

function passthrough(): Fetch {
  return async () =>
    new Response(JSON.stringify({ model: "m-1", answers: {}, usage: {} }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
}

function start(
  spec: { configPath: string | null; cwd: string; argv: readonly string[] } = {
    configPath: null,
    cwd: ".",
    argv: [],
  },
): Run {
  return setupRun(spec);
}

function fetchFor(run: Run, transport: Fetch = passthrough()): Fetch {
  return recordingFetch(run.sink, transport);
}

async function recordOnce(fetch: Fetch, state: Record<string, unknown>): Promise<void> {
  await fetch("https://api.test/v1/decisions", {
    method: "POST",
    body: JSON.stringify({
      state,
      questions: { is_name_purposeful: { type: "noul", instructions: "names are precise" } },
      model: "m",
    }),
  });
}

/** Closes and finishes a run whose record holds just `report` and no handles. */
function finish(run: Run, report = "{}"): void {
  writeRun(run, { report, manifest: {} });
  finishRun(run);
}

// Recording is ALWAYS-ON for a run, so every test pins JINT_RUNS_DIR at the tmp store; the one
// default-location test repoints HOME instead, so nothing ever lands in the real ~/.jint/runs.
beforeEach(() => {
  process.env.JINT_RUNS_DIR = DIR;
  rmSync(DIR, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env.JINT_RUNS_DIR;
  delete process.env.HOME;
  rmSync(DIR, { recursive: true, force: true });
});

describe("setupRun", () => {
  test("claims a staged dir named by a UUIDv7; finishRun renames it to the bare id", async () => {
    const run = start();
    expect(run.staged).toBe(`${ABS}/${run.id}.partial`);
    expect(run.final).toBe(`${ABS}/${run.id}`);
    expect(existsSync(run.staged)).toBe(true);
    expect(existsSync(run.final)).toBe(false);
    expect(runIdStartMs(run.id)).not.toBeNull();

    await recordOnce(fetchFor(run), { path: "src/a.ts", content: "export const x = 1;" });
    finish(run, '{"classifications":[]}');

    expect(existsSync(run.final)).toBe(true);
    expect(existsSync(run.staged)).toBe(false);
    expect(readdirSync(run.final)).toContain("report.json");
    expect(readdirSync(run.final)).toContain("manifest.json");
  });

  test("two runs that start in the same millisecond get different run dirs", () => {
    const clock = spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const first = start();
      const second = start();
      expect(second.staged).not.toBe(first.staged);
      // each a UUIDv7 of its own that carries the shared start
      expect(runIdStartMs(first.id)).toBe(1_700_000_000_000);
      expect(runIdStartMs(second.id)).toBe(1_700_000_000_000);
    } finally {
      clock.mockRestore();
    }
  });

  test("eight runs in one millisecond each keep their own requests and manifest", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const runs: Run[] = [];
      for (let i = 0; i < 8; i++) {
        const run = start({ configPath: null, cwd: `/run${i}`, argv: [] });
        runs.push(run);
        await recordOnce(fetchFor(run), { path: `run${i}.ts`, content: "x" });
        finish(run);
      }
      expect(new Set(runs.map((run) => run.id)).size).toBe(8);
      for (let i = 0; i < 8; i++) {
        const files = readdirSync(runs[i]!.final);
        expect(files.filter((f) => f.endsWith("-files-run" + i + ".ts.json"))).toHaveLength(1);
        expect(
          files.filter((f) => f.endsWith(".json") && f !== "manifest.json" && f !== "report.json"),
        ).toHaveLength(1);
        expect(JSON.parse(readFileSync(`${runs[i]!.final}/manifest.json`, "utf8")).cwd).toBe(
          `/run${i}`,
        );
      }
    } finally {
      clock.mockRestore();
    }
  });
});

describe("recordingFetch", () => {
  test("writes one pretty-printed request per call, named <unixts>-<kind>-<file>.json", async () => {
    const run = start();
    await recordOnce(fetchFor(run), { path: "src/a.ts", content: "export const x = 1;" });

    const list = listRequests(run.staged);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatch(/^\d+-files-a\.ts\.json$/);

    const request = JSON.parse(readFileSync(`${run.staged}/${list[0]}`, "utf8"));
    expect(request.url).toBe("https://api.test/v1/decisions");
    expect(request.status).toBe(200);
    expect(request.request.state.path).toBe("src/a.ts");
    expect(request.request.model).toBe("m");
    expect(request.response.model).toBe("m-1");
  });

  test("state shape drives the kind: single-element source -> elements, else files", async () => {
    const run = start();
    const fetch = fetchFor(run);
    await recordOnce(fetch, { path: "a.ts", source: "x" });
    await recordOnce(fetch, { path: "b.ts", content: "x" });

    const list = listRequests(run.staged);
    expect(list.some((f) => f.endsWith("-elements-a.ts.json"))).toBe(true);
    expect(list.some((f) => f.endsWith("-files-b.ts.json"))).toBe(true);
  });

  test("a call inside a judged element's call is recorded at that element, whatever its state holds", async () => {
    const run = start();
    const fetch = fetchFor(run);
    const element = { id: "e-1", path: "src/a.ts", source: "x" };
    const composed = { verb: "ui", path: "not the file", id: "not the element" };
    await inCall(element, ["r"], () => inCall(composed, ["r"], () => recordOnce(fetch, composed)));

    const list = listRequests(run.staged);
    expect(list[0]).toMatch(/-elements-a\.ts\.json$/);
    const request = JSON.parse(readFileSync(`${run.staged}/${list[0]}`, "utf8"));
    expect([request.path, request.id]).toEqual(["src/a.ts", "e-1"]);
  });

  test("same-millisecond collisions get a suffix, never concatenated", async () => {
    const run = start();
    const fetch = fetchFor(run);
    const body = JSON.stringify({
      state: { path: "a.ts", content: "x" },
      questions: { q: { type: "noul", instructions: "x" } },
    });
    await Promise.all([
      fetch("https://api.test/v1/decisions", { method: "POST", body }),
      fetch("https://api.test/v1/decisions", { method: "POST", body }),
      fetch("https://api.test/v1/decisions", { method: "POST", body }),
    ]);

    const list = listRequests(run.staged);
    expect(list).toHaveLength(3);
    for (const f of list) {
      expect(() => JSON.parse(readFileSync(`${run.staged}/${f}`, "utf8"))).not.toThrow();
    }
  });

  test("a failing store never breaks the observed call, and finishing it throws", async () => {
    process.env.JINT_RUNS_DIR = "/proc/definitely-not-writable";
    const run = start();
    const response = await fetchFor(run)("https://api.test/v1/decisions", {
      method: "POST",
      body: JSON.stringify({ state: { path: "a.ts", content: "x" }, questions: {} }),
    });
    expect(response.status).toBe(200);
    // the record cannot be filed: the run fails loud, naming the directory that holds it
    let failure: unknown = undefined;
    try {
      finish(run);
    } catch (thrown) {
      failure = thrown;
    }
    expect(failure).toMatchObject({
      code: "RUN_NOT_FINISHED",
      message: expect.stringContaining(run.staged),
    });
  });

  test("a null sink is the transport itself: nothing is written", async () => {
    let calls = 0;
    const transport: Fetch = async (input, init) => (calls++, passthrough()(input, init));
    const send = recordingFetch(null, transport);
    expect(send).toBe(transport);
    await send("https://api.test/v1/decisions", { method: "POST", body: "{}" });
    recordCacheHit(null, "https://api.test/v1/decisions", ["r"], {
      request: { state: { path: "a.ts" } },
      response: { answers: [] },
    });
    expect(calls).toBe(1);
    expect(listRequests(DIR)).toHaveLength(0);
  });

  test("summary: dir + written count after recording (override location flagged)", async () => {
    const run = start();
    expect(runRecord(run)).toEqual({
      dir: run.final,
      count: 0,
      cached: 0,
      override: true,
    });

    const fetch = fetchFor(run);
    await recordOnce(fetch, { path: "a.ts", content: "x" });
    await recordOnce(fetch, { path: "a.ts", content: "x" });

    const summary = runRecord(run);
    expect(summary.dir).toBe(`${ABS}/${run.id}`);
    expect(summary.count).toBe(2);
    expect(summary.override).toBe(true);
  });

  test("a call through a provider's own client records the real exchange, redacted, per attempt", async () => {
    const reply = { model: "m", answers: [], usage: { input_tokens: 3, output_tokens: 1 } };
    let attempt = 0;
    const run = start();
    const fetch = fetchFor(run, async () =>
      attempt++ === 0
        ? new Response(JSON.stringify({ error: "slow" }), { status: 429 })
        : new Response(JSON.stringify(reply), { status: 200 }),
    );
    const body = JSON.stringify({ model: "m", input: "x", questions: [] });
    await inCall({ id: "L1-L2", path: "src/a.ts", source: "x" }, ["rule in L1-L2"], async () => {
      for (let i = 0; i < 2; i++) {
        await fetch("https://user:pw@api.test/v1/decisions?key=sk-secret", {
          method: "POST",
          headers: { Authorization: "Bearer sk-secret" },
          body,
        });
      }
    });
    const list = listRequests(run.staged);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatch(/^\d+-elements-a\.ts(-1)?\.json$/);
    const texts = list.map((f) => readFileSync(`${run.staged}/${f}`, "utf8"));
    const files = texts.map((t) => JSON.parse(t));
    const failed = files.find((f) => f.status === 429);
    const ok = files.find((f) => f.status === 200);
    expect(Object.keys(ok).sort()).toEqual(
      [
        "durationMs",
        "id",
        "kind",
        "path",
        "questionIds",
        "request",
        "response",
        "status",
        "ts",
        "url",
      ].sort(),
    );
    expect(ok.id).toBe("L1-L2");
    expect(ok.questionIds).toEqual(["rule in L1-L2"]);
    expect(ok.url).toBe("https://api.test/v1/decisions");
    expect(ok.request).toEqual(JSON.parse(body));
    expect(ok.response).toEqual(reply);
    expect(failed.response).toEqual({ error: "slow" });
    for (const t of texts)
      for (const secret of ["sk-secret", "Bearer", "pw@"]) expect(t).not.toContain(secret);
  });

  test("the run's token totals read the Decisions usage shape; the manifest records the model sent and the host", async () => {
    const run = start();
    const fetch = fetchFor(
      run,
      async () =>
        new Response(
          JSON.stringify({
            model: "m-reply",
            answers: [],
            usage: {
              input_tokens: 40,
              output_tokens: 4,
              input_tokens_details: { cached_tokens: 8 },
            },
          }),
        ),
    );
    await inCall({ id: "L1", path: "src/a.ts", source: "x" }, ["r"], () =>
      fetch("https://api.test/v1/decisions", { method: "POST", body: "{}" }),
    );
    writeRun(run, { report: "{}", manifest: {} });
    finishRun(run);
    const manifest = JSON.parse(readFileSync(`${run.final}/manifest.json`, "utf8"));
    expect(manifest.usage).toEqual({ input: 40, output: 4, cached: 8 });
    expect(manifest.model).toBe("m-reply");
    expect(manifest.providerHost).toBe("api.test");
    expect(manifest).not.toHaveProperty("provider");
  });
});

describe("recordCacheHit", () => {
  test("writes a cached exchange of its own and counts it apart from calls", async () => {
    const run = start();
    recordCacheHit(run.sink, "https://api.test/v1/decisions", ["r"], {
      request: { state: { path: "a.ts", content: "x" } },
      response: { answers: [{ type: "predicate", name: "q0", probability: 0.2 }] },
    });
    const list = listRequests(run.staged);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatch(/^\d+-files-a\.ts\.json$/);
    expect(JSON.parse(readFileSync(`${run.staged}/${list[0]}`, "utf8")).cached).toBe(true);
    expect(runRecord(run)).toMatchObject({ count: 0, cached: 1 });
  });
});
