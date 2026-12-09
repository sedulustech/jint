import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileConfigRule } from "../config/load.ts";
import { recentRuns, serveApiRequest } from "../ui/api.ts";
import { lint, collectReport } from "./lint.ts";
import { createClassifier } from "./provider/client.ts";
import { setupRun, writeRun, type Run } from "./provider/debug.ts";
import { newRunId } from "./provider/run-id.ts";
import { guardInterrupt, run } from "./run.ts";
import type { ResolvedConfig } from "../config/load.ts";
import type { ClassifiedAnswer } from "./types.ts";

/** One files-target rule: a probe with a quiet handle, so a run over one file classifies once. */
const config = {
  input: "",
  include: [],
  exclude: [],
  customRules: [],
  rules: [
    compileConfigRule(
      {
        name: "is_probe",
        instructions: "Is it short?",
        criteria: { true: "It holds.", false: "It does not hold." },
        target: "files",
        handle: { warn: { greater_than: 0.9 } },
      },
      "run.test.ts",
    ),
  ],
} as unknown as ResolvedConfig;

/** A Decisions-shaped endpoint: every question a predicate answered at 0.2. */
function startProvider(): { baseUrl: string; stop: () => void } {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as {
        model: string;
        questions: { name: string; type: string }[];
      };
      const answers = body.questions.map((q) => ({
        type: "predicate",
        name: q.name,
        probability: 0.2,
      }));
      return Response.json({
        model: "m-run",
        answers,
        usage: { input_tokens: 2, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } },
      });
    },
  });
  return { baseUrl: `http://localhost:${server.port}`, stop: () => server.stop(true) };
}

const SOURCE =
  "export function addSeconds(epoch: number, seconds: number): number {\n  return epoch + seconds;\n}\n";

let scratch: string;
let source: string;
let provider: { baseUrl: string; stop: () => void };
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "jint-run-"));
  source = join(scratch, "sample.ts");
  writeFileSync(source, SOURCE);
  provider = startProvider();
  for (const name of ["JINT_RUNS_DIR", "JINT_API_URL", "JINT_API_KEY"]) {
    saved[name] = process.env[name];
  }
  process.env.JINT_RUNS_DIR = join(scratch, "runs");
  process.env.JINT_API_URL = `${provider.baseUrl}/v1/decisions`;
  process.env.JINT_API_KEY = "test";
});

afterEach(() => {
  provider.stop();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

const runsRoot = (): string => join(scratch, "runs");

describe("run", () => {
  test("a completed run has both files under its id, and the store lists it", async () => {
    const { run: record, report } = await run({
      config,
      input: source,
      configPath: null,
      cwd: scratch,
      argv: ["jint", "run", source],
      cache: false,
    });

    expect(record.staged).toBe(`${runsRoot()}/${record.id}.partial`);
    expect(record.final).toBe(`${runsRoot()}/${record.id}`);
    expect(existsSync(record.staged)).toBe(false);
    expect(existsSync(record.final)).toBe(true);

    const files = readdirSync(record.final);
    expect(files).toContain("report.json");
    expect(files).toContain("manifest.json");
    expect(files.some((name) => /^\d+-files-.+\.json$/.test(name))).toBe(true);

    // the report's pointer and the manifest are the same run, with the same usage
    const stored = JSON.parse(readFileSync(join(record.final, "report.json"), "utf8"));
    expect(stored.run.id).toBe(record.id);
    expect(stored.run.dir).toBe(record.final);
    const manifest = JSON.parse(readFileSync(join(record.final, "manifest.json"), "utf8"));
    expect(manifest.model).toBe("m-run");
    expect(manifest.usage).toEqual({ input: 2, output: 1, cached: 0 });
    expect(report.run?.model).toBe(manifest.model);
    expect(report.run?.usage).toEqual(manifest.usage);

    const listed = await recentRuns(5, { root: runsRoot() });
    expect(listed.map((entry) => entry.id)).toContain(record.id);
  });

  test("the run id is the directory the requests were recorded under", async () => {
    const { run: record } = await run({
      config,
      input: source,
      configPath: null,
      cwd: scratch,
      argv: ["jint", "run", source],
      cache: false,
    });
    const requestFiles = readdirSync(record.final).filter((name) => /^\d+-/.test(name));
    expect(requestFiles.length).toBeGreaterThan(0);
    expect(record.final.split("/").pop()).toBe(record.id);
  });

  test("a null sink writes nothing: no run dir, no requests", async () => {
    const transport = async () =>
      Response.json({
        model: "m",
        answers: [{ type: "predicate", name: "q0", probability: 0.2 }],
        usage: {},
      });
    const classifier = createClassifier({
      apiKey: "k",
      cache: false,
      sink: null,
      fetch: transport,
    });
    await classifier(
      { path: "src/a.ts", content: "export const x = 1;", id: "L1-L1", includePath: true },
      { is_probe: { type: "noul", instructions: "Is it short?" } },
    );
    expect(existsSync(runsRoot())).toBe(false);

    const fake = async (
      _state: unknown,
      questions: Record<string, unknown>,
    ): Promise<Record<string, ClassifiedAnswer>> =>
      Object.fromEntries(Object.keys(questions).map((key) => [key, { value: 0.2 }]));
    const report = await collectReport(
      lint({ config, input: source, classifier: fake, sink: null, cache: false }),
    );
    expect(report.classifications.length).toBe(1);
    expect(report.run?.id).toBeUndefined();
    expect(existsSync(runsRoot())).toBe(false);
  });

  test("a staged directory is never listed, even when its files are already written", async () => {
    const record = setupRun({ configPath: null, cwd: scratch, argv: ["jint", "run", source] });
    record.sink.record({
      ts: new Date().toISOString(),
      url: "https://api.test/v1/decisions",
      path: "src/a.ts",
      kind: "files",
      status: 200,
      request: { state: { path: "src/a.ts", content: "x" } },
      response: { answers: [] },
    });
    writeRun(record, { report: '{"classifications":[]}', manifest: { handles: {} } });

    expect(existsSync(join(record.staged, "report.json"))).toBe(true);
    const listed = await recentRuns(5, { root: runsRoot() });
    expect(listed.map((entry) => entry.id)).not.toContain(record.id);
    // and it is never renamed: the crash left the staging directory as it was
    expect(existsSync(record.final)).toBe(false);

    // the UI's own list skips the staging directory too: a crash is not a run to render
    const response = await serveApiRequest(new Request("http://x/api/runs"), { root: runsRoot() });
    const ui = (await response!.json()) as { runs: { id: string }[] };
    expect(ui.runs.map((entry) => entry.id)).not.toContain(record.id);
  });

  test("recentRuns lists only directories that hold report.json", async () => {
    const withoutReport = join(runsRoot(), "018bcfe5-6801-7000-8000-000000000001");
    mkdirSync(withoutReport, { recursive: true });
    writeFileSync(join(withoutReport, "1700000000001-files.json"), "{}");
    expect(await recentRuns(5, { root: runsRoot() })).toEqual([]);
  });

  test("a composition that throws mid-run leaves no directory under runsRoot", async () => {
    const throwing = {
      ...config,
      rules: [
        {
          ...config.rules[0]!,
          resolve: (): never => {
            throw new Error("boom");
          },
        },
      ],
    } as unknown as ResolvedConfig;

    await expect(
      run({
        config: throwing,
        input: source,
        configPath: null,
        cwd: scratch,
        argv: ["jint", "run", source],
        cache: false,
      }),
    ).rejects.toThrow("boom");

    // the run had already recorded a request: the cleanup removed a directory that held one
    expect(readdirSync(runsRoot())).toEqual([]);
  });

  test("a rename that fails throws RUN_NOT_FINISHED and keeps the staged record", async () => {
    const clock = 1_700_000_000_000;
    const now = spyOn(Date, "now").mockReturnValue(clock);
    const random = spyOn(globalThis.crypto, "getRandomValues").mockImplementation(
      <T extends ArrayBufferView | null>(array: T): T => {
        if (array !== null)
          new Uint8Array(array.buffer, array.byteOffset, array.byteLength).fill(0xab);
        return array;
      },
    );
    try {
      // a run id is drawn from those two sources, so the id this run claims is known in advance
      const id = newRunId(clock);
      const occupied = join(runsRoot(), id);
      mkdirSync(occupied, { recursive: true });
      writeFileSync(join(occupied, "1700000000000-files.json"), "{}");

      const thrown = await run({
        config,
        input: source,
        configPath: null,
        cwd: scratch,
        argv: ["jint", "run", source],
        cache: false,
      }).then(
        () => {
          throw new Error("the run finished: the rename should have failed");
        },
        (error: unknown) => error as Error & { code?: string },
      );

      expect(thrown.code).toBe("RUN_NOT_FINISHED");
      expect(thrown.message).toContain(id);
      expect(thrown.message).toContain(`${id}.partial`);
      // the record is the only copy: the failed rename leaves the staged run in place
      expect(existsSync(join(runsRoot(), `${id}.partial`, "report.json"))).toBe(true);
      expect(existsSync(join(runsRoot(), `${id}.partial`, "manifest.json"))).toBe(true);
    } finally {
      now.mockRestore();
      random.mockRestore();
    }
  });
});

describe("guardInterrupt", () => {
  test("an interrupt removes the staging directory and re-raises the same signal", () => {
    const record: Run = {
      id: "run-1",
      staged: join(mkdtempSync(join(tmpdir(), "jint-guard-")), "run-1.partial"),
      final: "",
    } as Run;
    mkdirSync(record.staged, { recursive: true });
    writeFileSync(join(record.staged, "report.json"), "{}");
    const heard: string[] = [];
    const raised: string[] = [];
    const listeners = new Map<string, () => void>();
    const host = {
      pid: 42,
      once: (event: string, listener: () => void) => listeners.set(event, listener),
      off: (event: string) => listeners.delete(event),
      kill: (pid: number, signal: string) => {
        raised.push(`${pid}:${signal}`);
        return true;
      },
    };
    const forget = guardInterrupt(record, host);
    expect([...listeners.keys()].sort()).toEqual(["SIGINT", "SIGTERM"]);
    listeners.get("SIGINT")!();
    heard.length = 0;
    expect(existsSync(record.staged)).toBe(false);
    expect(raised).toEqual(["42:SIGINT"]);
    forget();
    expect(listeners.size).toBe(0);
  });
});
