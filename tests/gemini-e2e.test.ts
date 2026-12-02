import { afterAll, describe, expect, jest, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "./helpers/cli.ts";
import { rmScratchTree, scratchDir } from "./helpers/dir.ts";

jest.setTimeout(60_000);

// A run against a server that speaks the Gemini protocol. A local server can never be Google's
// host, so the url's /v1beta/decisions suffix is what picks the adapter; the server is a real HTTP
// one, so the adapter's own transport (path, key header, body) runs.
const KEY = "gemini-test-key";
const MODEL = "gemini-decision-1";

const RULE = {
  name: "is_mug_damaged",
  kind: "noul",
  target: "files",
  instructions: "Did the mug arrive damaged?",
  criteria: { true: "The mug arrived damaged.", false: "The mug arrived intact." },
  handle: { warn: { greater_than: 0.5 }, error: { greater_than: 0.9 } },
};

const scratch: string[] = [];
afterAll(() => scratch.forEach(rmScratchTree));

interface GeminiBody {
  model: string;
  input: string;
  questions: Record<
    string,
    { type: string; instructions: string; criteria?: Record<string, string> }
  >;
}

interface Call {
  path: string;
  key: string | null;
  authorization: string | null;
  body: GeminiBody;
}

function startGemini() {
  const seen: Call[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const body = (await request.json()) as GeminiBody;
      seen.push({
        path: new URL(request.url).pathname,
        key: request.headers.get("x-goog-api-key"),
        authorization: request.headers.get("authorization"),
        body,
      });
      return Response.json({
        answers: { q0: { type: "noul", noul: 0.97 } },
        usage: { total_input_tokens: 34 },
      });
    },
  });
  return {
    seen,
    url: `http://127.0.0.1:${server.port}/v1beta/decisions`,
    stop: () => server.stop(true),
  };
}

describe("jint run against a Gemini server", () => {
  test("asks /v1beta/decisions with x-goog-api-key, sends the state in input, and reports the tier's severity", async () => {
    const dir = scratchDir(`jint-gemini-${Math.random().toString(36).slice(2)}`);
    scratch.push(dir);
    const config = join(dir, "jint.config.json");
    const source = join(dir, "subject.ts");
    writeFileSync(config, JSON.stringify({ rules: { use: [RULE] } }));
    writeFileSync(source, "export const one = 1;\n");
    const server = startGemini();
    try {
      const run = await runCli(["run", source, "--config", config, "--json"], {
        env: {
          JINT_API_URL: server.url,
          JINT_API_KEY: KEY,
          JINT_API_MODEL: "",
          OPENAI_API_KEY: "",
        },
      });
      expect(run.stderr).not.toMatch(/provider (error|warn|backoff)/);
      expect(run.code).toBe(1); // the error tier fires: the run fails
      const report = JSON.parse(run.stdout);
      expect(report.classifications[0]).toMatchObject({ rule: RULE.name, value: 0.97 });
      expect(report.findings).toEqual([
        expect.objectContaining({ rule: RULE.name, value: 0.97, severity: "error" }),
      ]);
      expect(report.status).toBe("fail");
      expect(report.inputs).toEqual([{ input: source, status: "fail" }]);

      expect(server.seen).toHaveLength(1);
      const [call] = server.seen;
      expect(call!.path).toBe("/v1beta/decisions");
      expect(call!.key).toBe(KEY);
      expect(call!.authorization).toBeNull();
      expect(call!.body.model).toBe(MODEL);
      // the state travels as text, without the path the rule did not ask for
      expect(typeof call!.body.input).toBe("string");
      expect(JSON.parse(call!.body.input)).toEqual({ content: "export const one = 1;" });
      const keys = Object.keys(call!.body.questions);
      expect(keys).toHaveLength(1);
      for (const key of keys) expect(key).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(call!.body.questions[keys[0]!]).toMatchObject({
        type: "noul",
        instructions: RULE.instructions,
        criteria: {
          true_description: RULE.criteria.true,
          false_description: RULE.criteria.false,
        },
      });
    } finally {
      server.stop();
    }
  });
});
