/**
 * Run recording for the provider adapter: one run, one transaction. setupRun claims the run's
 * staging directory, every recorded exchange is written into it through the run's sink, writeRun
 * lays the report and the manifest beside the exchanges, and finishRun renames the staging
 * directory into its final name. Only then is the run part of the store. A crash leaves
 * `<id>.partial`, which no listing reads and no run finishes.
 *
 * The recorder captures the exact bytes the provider's client sends — not our pre-client question
 * objects — plus the manifest and the machine report, so any run can be replayed, inspected, or
 * judged from real payloads. A store that refuses one write never stops the run: the dropped file
 * warns. A store that refuses the run's final name fails the run, because a record nobody can find
 * is not a record. JINT_RUNS_DIR moves WHERE the run dir lands, never WHETHER one is written.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { SetupError } from "../types.ts";
import { newRunId } from "./run-id.ts";
import type { RelationsServer } from "../relations/relations.ts";

/** The staging suffix: a run directory carrying it is never a run, and is never finished. */
export const RUN_PARTIAL_SUFFIX = ".partial";

const REPORT_FILE = "report.json";
const MANIFEST_FILE = "manifest.json";

/**
 * One exchange as the recorder writes it: its own pretty-printed JSON file (ts, url, request body,
 * response status + body), named <unixts>-<kind>-<file>.json, under the run's staging dir. The kind
 * (elements / files) is derived from the request's state shape.
 */
export interface RequestRecord {
  ts: string;
  url: string;
  id?: string;
  path?: string;
  kind?: "elements" | "files";
  durationMs?: number;
  questionIds?: string[];
  status: number;
  /** Served from the answer cache instead of a call: nothing was sent. */
  cached?: true;
  request?: unknown;
  response?: unknown;
}

/**
 * What this run recorded: its finished directory, the live call count, cache hits, and whether
 * JINT_RUNS_DIR moved it.
 */
export interface RequestRecordSummary {
  dir: string;
  count: number;
  /** Answers served from the answer cache instead of a call (each also leaves a record file). */
  cached: number;
  override: boolean;
}

/** The manifest's caller-supplied half: what the run measured and how, minus the recorder's facts. */
export interface ManifestInput {
  /**
   * Per-rule declarative handle snapshot (rule -> NoulHandlerData | ScoreHandlerData), so any
   * consumer can recompute severity exactly. custom-tier rules are absent (code policy, not data).
   */
  handles?: Record<string, unknown>;
  /**
   * The language servers this run started, with the serverInfo each reported at initialize: which
   * program answered the relations a rule composed its state from.
   */
  relations?: { readonly servers: readonly RelationsServer[] };
}

/** The transaction's two acts a caller may observe: a request recorded, the record closed. */
export interface RunSink {
  /** Write one exchange into the run's staging directory. */
  record(request: RequestRecord): void;
  /** Write the run's report and manifest into the staging directory. */
  close(record: { report: string; manifest: ManifestInput }): void;
}

/**
 * One run's record: the id it claims, the staging directory it writes into while it runs, and the
 * final directory finishRun renames it to.
 */
export interface Run {
  id: string;
  /** `<runs>/<id>.partial`: where the run writes until it finishes. */
  staged: string;
  /** `<runs>/<id>`: where the finished run lives. */
  final: string;
  sink: RunSink;
}

/** What the run cost so far: the model that answered, the wall time, and the tokens used. */
export interface RunStats {
  readonly model?: string;
  readonly durationMs: number;
  readonly usage: { readonly input: number; readonly output: number; readonly cached: number };
}

interface RunTarget {
  id: string;
  staged: string;
  final: string;
}

interface RunSpec {
  configPath: string | null;
  cwd: string;
  argv: readonly string[];
}

/**
 * Claims the run's staging directory, named by a new run id. mkdir without `recursive` fails with
 * EEXIST atomically, so a run never writes into another's dir: on the rare clash it draws a new id.
 * An unwritable store is not claimable: it warns with the cause and the dir is returned as named,
 * so one dropped exchange never breaks the run it observes. The run's own finish reports the
 * store.
 */
function claimRunDir(base: string, start: number): RunTarget {
  try {
    mkdirSync(base, { recursive: true });
    for (;;) {
      const id = newRunId(start);
      const staged = `${base}/${id}${RUN_PARTIAL_SUFFIX}`;
      try {
        mkdirSync(staged);
        return { id, staged, final: `${base}/${id}` };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
  } catch (err) {
    process.emitWarning(new Error(`jint: cannot claim a run dir in ${base}`, { cause: err }));
    const id = newRunId(start);
    return { id, staged: `${base}/${id}${RUN_PARTIAL_SUFFIX}`, final: `${base}/${id}` };
  }
}

/** A url without userinfo or query: a recorded request must never carry a credential. */
function redactUrl(input: string): string {
  try {
    const url = new URL(input);
    url.username = "";
    url.password = "";
    url.search = "";
    return url.toString();
  } catch {
    return input;
  }
}

/** The url host a record names (a host only: never a path, userinfo or key). */
function hostOf(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/**
 * Parsed when it parses, else verbatim: a non-JSON payload (a proxy's HTML error page, say) is
 * evidence.
 */
function asJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export interface CallContext {
  id: string;
  questionIds: string[];
  path: string;
  kind: "elements" | "files";
}

const callSlot = new AsyncLocalStorage<CallContext>();

/**
 * Runs `body` as the call of `state`: the exchanges it makes are recorded as that call's. A call
 * that is already running keeps its address: a custom rule composes its own state, so only the
 * element it judges can say where the answer belongs.
 */
export function inCall<T>(
  state: { id: string; path: string; source?: string },
  questionIds: string[],
  body: () => Promise<T>,
): Promise<T> {
  const address = callSlot.getStore() ?? {
    id: state.id,
    path: state.path,
    kind: state.source === undefined ? ("files" as const) : ("elements" as const),
  };
  const call: CallContext = { ...address, questionIds };
  return callSlot.run(call, body);
}

/**
 * Runs `body` as a call that carries only the questions `ids`, in that order: when part of a
 * state's questions come from the answer cache, the request holds the rest, and its record must
 * name those positions.
 */
export function inQuestions<T>(ids: string[], body: () => Promise<T>): Promise<T> {
  const call = callSlot.getStore();
  return call === undefined ? body() : callSlot.run({ ...call, questionIds: ids }, body);
}

/**
 * The tokens a recorded reply reports: the Decisions API's usage (input_tokens,
 * input_tokens_details).
 */
function tokensOf(response: unknown): { input: number; output: number; cached: number } {
  const reply = (typeof response === "object" && response !== null ? response : {}) as {
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      input_tokens_details?: { cached_tokens?: number };
    };
  };
  const usage = reply.usage;
  return {
    input: usage?.input_tokens ?? 0,
    output: usage?.output_tokens ?? 0,
    cached: usage?.input_tokens_details?.cached_tokens ?? 0,
  };
}

/** The state a record carries, when its request has one. */
function recordState(record: RequestRecord): Record<string, unknown> {
  const request = record.request;
  if (typeof request !== "object" || request === null) return {};
  const state = (request as { state?: unknown }).state;
  return typeof state === "object" && state !== null ? (state as Record<string, unknown>) : {};
}

/**
 * One exchange as its own file in the run dir, named by kind and the file it concerns. The name
 * falls back to the state's own path (a cache hit carries no call address), then to "state".
 */
function writeRecordFile(dir: string, record: RequestRecord): void {
  mkdirSync(dir, { recursive: true });
  const state = recordState(record);
  const kind = record.kind ?? ("source" in state ? "elements" : "files");
  const name = (record.path ?? String(state.path ?? "state")).split("/").pop();
  const stamp = Date.now();
  let file = `${dir}/${stamp}-${kind}-${name}.json`;
  for (let i = 1; existsSync(file); i++) file = `${dir}/${stamp}-${kind}-${name}-${i}.json`;
  writeFileSync(file, JSON.stringify(record, null, 2));
}

/**
 * The run's own sink: writes each exchange and, on close, the report and manifest. It keeps the
 * run's counters in one place, so the report's pointer and the manifest never disagree about what
 * the run used.
 */
class RunRecorder implements RunSink {
  private readonly startedAt = Date.now();
  private readonly override = process.env.JINT_RUNS_DIR !== undefined;
  private model: string | undefined;
  private host: string | undefined;
  private usage = { input: 0, output: 0, cached: 0 };
  private count = 0;
  private cached = 0;

  constructor(
    private readonly target: RunTarget,
    private readonly spec: RunSpec,
  ) {}

  record(request: RequestRecord): void {
    try {
      writeRecordFile(this.target.staged, request);
    } catch (err) {
      // Recording never breaks the run it observes: the dropped file IS the warning.
      process.emitWarning(
        new Error(`jint: could not record a request in ${this.target.staged}`, { cause: err }),
      );
      return;
    }
    if (request.cached === true) {
      const answers = (request.response as { answers?: unknown } | null)?.answers;
      this.cached += Array.isArray(answers) ? answers.length : 0;
      return;
    }
    this.count += 1;
    this.observe(request);
  }

  /** The reply is the only authority for the model and the counts. */
  private observe(request: RequestRecord): void {
    const replied = (request.response as { model?: unknown } | null)?.model;
    if (typeof replied === "string") this.model = replied;
    const counted = tokensOf(request.response);
    this.usage.input += counted.input;
    this.usage.output += counted.output;
    this.usage.cached += counted.cached;
    const host = hostOf(request.url);
    if (host !== null) this.host = host;
  }

  stats(): RunStats {
    return {
      model: this.model,
      durationMs: Date.now() - this.startedAt,
      usage: { ...this.usage },
    };
  }

  summary(): RequestRecordSummary {
    return {
      dir: this.target.final,
      count: this.count,
      cached: this.cached,
      override: this.override,
    };
  }

  close(record: { report: string; manifest: ManifestInput }): void {
    const stamps = {
      createdAt: new Date(this.startedAt).toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const manifest: Record<string, unknown> = {
      ...stamps,
      ...this.spec,
      ...this.stats(),
      providerHost: this.host,
    };
    if (record.manifest.handles !== undefined) manifest.handles = record.manifest.handles;
    if (record.manifest.relations !== undefined) manifest.relations = record.manifest.relations;
    try {
      writeFileSync(join(this.target.staged, REPORT_FILE), record.report);
    } catch (err) {
      process.emitWarning(
        new Error(`jint: could not record the run report in ${this.target.staged}`, {
          cause: err,
        }),
      );
    }
    try {
      writeFileSync(
        join(this.target.staged, MANIFEST_FILE),
        JSON.stringify(manifest, null, 2) + "\n",
      );
    } catch (err) {
      // Recording never breaks the run it observes: the dropped manifest IS the warning.
      process.emitWarning(
        new Error(`jint: could not record the run manifest in ${this.target.staged}`, {
          cause: err,
        }),
      );
    }
  }
}

/**
 * Start a run: claim the staging directory, name it by a new UUIDv7, and return the handle whose
 * sink every recorded exchange goes through. Writes into `<runs>/<id>.partial`; finishRun moves
 * it.
 */
export function setupRun(spec: {
  configPath: string | null;
  cwd: string;
  argv: readonly string[];
}): Run {
  const target = claimRunDir(runsBase(), Date.now());
  const sink = new RunRecorder(target, spec);
  return { ...target, sink };
}

/** The sink decides where: the staging directory, one rename away from visible. */
export function writeRun(run: Run, record: { report: string; manifest: ManifestInput }): void {
  run.sink.close(record);
}

/**
 * Finish the run: rename `<id>.partial` to `<id>`. Only a completed run is renamed. A failed rename
 * throws, naming the run and the directory that still holds its record: the record is the only
 * copy, so the caller keeps it rather than deleting the run it could not file.
 */
export function finishRun(run: Run): void {
  try {
    renameSync(run.staged, run.final);
  } catch (cause) {
    throw new SetupError(
      "RUN_NOT_FINISHED",
      `could not finish the run ${run.id}: its record is still in ${run.staged}`,
      { cause },
    );
  }
}

/** The recorder behind a sink, or undefined for a caller-supplied one. */
function recorderOf(run: Run): RunRecorder | undefined {
  return run.sink instanceof RunRecorder ? run.sink : undefined;
}

/**
 * The run's model, duration and token usage, from the recorder's own counters. The report's pointer
 * and the manifest both read it here, so the two never disagree about what the run used.
 */
export function runStats(run: Run): RunStats {
  return (
    recorderOf(run)?.stats() ?? {
      durationMs: 0,
      usage: { input: 0, output: 0, cached: 0 },
    }
  );
}

/** What the run's recorder wrote, for the end-of-run notice: its directory, calls, cache hits. */
export function runRecord(run: Run): RequestRecordSummary {
  return (
    recorderOf(run)?.summary() ?? {
      dir: run.final,
      count: 0,
      cached: 0,
      override: process.env.JINT_RUNS_DIR !== undefined,
    }
  );
}

/**
 * The run-store base directory: $JINT_RUNS_DIR, else <homedir>/.jint/runs — ONE var, one root, no
 * precedence chain. The same resolution the recorder applies, exported so the UI server serves the
 * SAME store the recorder writes (no second homedir constant in the SDK).
 *
 * Deliberation note (recorded, not implemented): if a container one-knob need ever materializes,
 * the future shape is a JINT_HOME base the specific vars DEFAULT FROM (JINT_GRAMMAR_DIR,
 * JINT_RUNS_DIR; specific always wins) — never an umbrella tier.
 */
export function runsBase(): string {
  return process.env.JINT_RUNS_DIR !== undefined
    ? resolve(process.env.JINT_RUNS_DIR)
    : `${homedir()}/.jint/runs`;
}

/**
 * Records the answers a call took from the answer cache as an exchange of their own: the request
 * they stand for and the reply as stored, with no usage (nothing was sent). The run view reads it
 * like any other request file; `cached: true` marks it.
 */
export function recordCacheHit(
  sink: RunSink | null | undefined,
  url: string,
  ids: string[],
  exchange: { request: unknown; response: unknown },
): void {
  if (sink == null) return;
  const stored = callSlot.getStore();
  const call = stored === undefined ? undefined : { ...stored, questionIds: ids };
  sink.record({
    ts: new Date().toISOString(),
    url: redactUrl(url),
    id: call?.id,
    path: call?.path,
    kind: call?.kind,
    durationMs: 0,
    questionIds: call?.questionIds,
    status: 200,
    cached: true,
    request: exchange.request,
    response: exchange.response,
  });
}

interface Exchange {
  input: string;
  init?: RequestInit;
  response: Response;
  startedAt: number;
}

async function recordExchange(sink: RunSink, exchange: Exchange): Promise<void> {
  const { input, init, response, startedAt } = exchange;
  const call = callSlot.getStore();
  const requestText = await new Request(input, init ?? {}).text();
  const responseText = await response.clone().text();
  const body = asJson(typeof init?.body === "string" ? init.body : requestText);
  sink.record({
    ts: new Date().toISOString(),
    url: redactUrl(input),
    id: call?.id,
    path: call?.path,
    kind: call?.kind,
    durationMs: Date.now() - startedAt,
    questionIds: call?.questionIds,
    status: response.status,
    request: body,
    response: asJson(responseText),
  });
}

/**
 * Wrap the classifier's transport so every call records into `sink`. A null sink IS the transport:
 * a caller that wants no files asks for none. JINT_RUNS_DIR never changes WHETHER — only WHERE the
 * run dir lands.
 */
export function recordingFetch(
  sink: RunSink | null | undefined,
  transport: (input: string, init?: RequestInit) => Promise<Response>,
): (input: string, init?: RequestInit) => Promise<Response> {
  if (sink == null) return transport;
  return async (input, init) => {
    const startedAt = Date.now();
    const response = await transport(input, init);
    // Recording never breaks the call it observes.
    await recordExchange(sink, { input, init, response, startedAt }).catch((cause: unknown) => {
      process.emitWarning(new Error("jint: could not record a request", { cause }));
    });
    return response;
  };
}
