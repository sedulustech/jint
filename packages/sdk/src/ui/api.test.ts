import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { serveApiRequest, requestsRoot } from "./api.ts";

const STARTED = "2023-11-14T22:13:20.001Z";
/** A run still recording: no manifest yet, so its start comes from its UUIDv7 id. */
const RECORDING = "018bcfe5-6801-7000-8000-000000000001";

const get = async (path: string, root: string): Promise<Response> =>
  (await serveApiRequest(new Request("http://x" + path), { root })) as Response;

describe("requestsRoot default", () => {
  test("defaults to the SDK's runsBase (JINT_RUNS_DIR scratch, else the homedir store); opts override", () => {
    const withoutEnv = requestsRoot();
    if (process.env.JINT_RUNS_DIR !== undefined) {
      expect(withoutEnv).toBe(resolve(process.env.JINT_RUNS_DIR));
    } else {
      expect(withoutEnv.endsWith(join(".jint", "runs"))).toBe(true);
    }
    // options.root wins over the env default (tests, embedded servers)
    expect(requestsRoot({ root: "/tmp/opt-root" })).toBe(resolve("/tmp/opt-root"));
  });
});

describe("listRuns error surface", () => {
  test("missing root -> 200 with empty runs (absence is data), no path leak", async () => {
    const res = await get("/api/runs", join(tmpdir(), "definitely-not-here-12345"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs: unknown[] };
    expect(Array.isArray(body.runs)).toBe(true);
    expect(body.runs).toEqual([]);
  });

  test("manifests list newest-first; legacy, config-less, and even manifest-less dirs are VISIBLE", async () => {
    const root = mkdtempSync(join(tmpdir(), "jint-ui-"));
    try {
      for (const id of ["100", "200", "300"]) {
        mkdirSync(join(root, id));
        writeFileSync(
          join(root, id, "manifest.json"),
          JSON.stringify({
            configPath: `/cfg/${id}.json`,
            cwd: `/src/tree-${id}`,
            createdAt: STARTED,
          }),
        );
        writeFileSync(join(root, id, "1700000000001-files.json"), "{}"); // a run has requests
      }
      // config-less run: VISIBLE, marked as default rules - never silently dropped
      mkdirSync(join(root, "500"));
      writeFileSync(join(root, "500", "manifest.json"), JSON.stringify({ createdAt: STARTED }));
      writeFileSync(join(root, "500", "1700000000001-files.json"), "{}");
      // migrated pre-store run: legacy manifest, no cwd/config - must NOT read as default rules
      mkdirSync(join(root, "600"));
      writeFileSync(
        join(root, "600", "manifest.json"),
        JSON.stringify({ configPath: null, createdAt: STARTED, legacy: true, argv: [] }),
      );
      writeFileSync(join(root, "600", "1700000000001-files.json"), "{}");
      mkdirSync(join(root, RECORDING));
      writeFileSync(join(root, RECORDING, "1700000000001-files-cap.json"), "{}");
      writeFileSync(join(root, "stray.json"), "{}");
      const res = await get("/api/runs", root);
      const body = (await res.json()) as {
        runs: {
          id: string;
          createdAt: string;
          configPath: string | null;
          cwd?: string;
          legacy?: boolean;
        }[];
      };
      expect(body.runs.map((r) => r.id)).toEqual(["600", "500", "300", "200", "100", RECORDING]);
      expect(body.runs[0]!.legacy).toBe(true);
      expect(body.runs[0]!.configPath).toBeNull();
      expect(body.runs[1]!.legacy).toBe(false);
      expect(body.runs[1]!.configPath).toBeNull();
      expect(body.runs[2]!.configPath).toBe("/cfg/300.json");
      expect(body.runs[2]!.cwd).toBe("/src/tree-300");
      // manifest-less: lists as unknown-config, never fakes legacy, starts when its id says
      expect(body.runs[5]!.configPath).toBeNull();
      expect(body.runs[5]!.legacy).toBe(false);
      expect(body.runs[5]!.createdAt).toBe(STARTED);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("traversal rejected with 400", async () => {
    const res = await get("/api/runs/..%2f..%2fetc", tmpdir());
    expect(res.status).toBe(400);
  });
});

describe("a composed state's address", () => {
  test("two rules that each compose a state for one element open their own request", async () => {
    const root = mkdtempSync(join(tmpdir(), "jint-ui-"));
    try {
      const dir = join(root, "700");
      mkdirSync(dir);
      const input = "a.md#e-1";
      const request = (rule: string, noul: number) => ({
        ts: STARTED,
        path: "a.md",
        id: "e-1",
        kind: "elements",
        status: 200,
        questionIds: [rule],
        request: {
          model: "m",
          input: [{ role: "user", content: [{ type: "input_json", data: { verb: "ui" } }] }],
          questions: [{ type: "predicate", name: "q0", instructions: rule }],
        },
        response: { answers: [{ type: "predicate", name: "q0", probability: noul }] },
      });
      writeFileSync(join(dir, "1-elements-a.md.json"), JSON.stringify(request("first", 0.2)));
      writeFileSync(join(dir, "2-elements-a.md.json"), JSON.stringify(request("second", 0.9)));
      const run = (await (await get("/api/runs/700", root)).json()) as {
        results: { element: boolean; elementId: string }[];
      };
      expect(run.results.map((r) => [r.element, r.elementId])).toEqual([
        [true, "e-1"],
        [true, "e-1"],
      ]);
      for (const [rule, noul] of [
        ["first", 0.2],
        ["second", 0.9],
      ] as const) {
        const address = new URLSearchParams({ rule, input });
        const res = await get(`/api/runs/700/original?${address}`, root);
        const body = (await res.json()) as {
          classification: { answer: { noul: number } } | null;
        };
        expect(body.classification?.answer.noul).toBe(noul);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("addressing a classification by id", () => {
  const READING = { id: "01a23501-eb5e-78bb-aeba-5bb596536b0a", rule: "r", input: "a.ts#u" };

  /** A run whose report holds one reading, built the way every run on disk is built. */
  function rootWithReport(): string {
    const root = mkdtempSync(join(tmpdir(), "jint-address-"));
    mkdirSync(join(root, "700"), { recursive: true });
    writeFileSync(join(root, "700", "1700000000001-files.json"), "{}");
    writeFileSync(
      join(root, "700", "report.json"),
      JSON.stringify({ classifications: [READING], findings: [] }),
    );
    return root;
  }

  test("the address route resolves an id to the rule and input it names", async () => {
    const root = rootWithReport();
    try {
      const res = (await serveApiRequest(
        new Request(`http://x/api/runs/700/address?classification=${READING.id}`),
        { root },
      )) as Response;
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ rule: "r", input: "a.ts#u" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the address route refuses an unknown id and a missing one", async () => {
    const root = rootWithReport();
    try {
      expect((await get("/api/runs/700/address?classification=nope", root)).status).toBe(404);
      expect((await get("/api/runs/700/address", root)).status).toBe(400);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the classifications list accepts an id in place of rule and input", async () => {
    const root = rootWithReport();
    try {
      const res = (await serveApiRequest(
        new Request(`http://x/api/runs/700/classifications?classification=${READING.id}`),
        { root },
      )) as Response;
      expect(res.status).toBe(200);
      expect(await res.json()).toHaveProperty("classifications");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an id no report holds lists nothing, and says why", async () => {
    const root = rootWithReport();
    try {
      const res = await get("/api/runs/700/classifications?classification=nope", root);
      expect(res.status).toBe(400);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
