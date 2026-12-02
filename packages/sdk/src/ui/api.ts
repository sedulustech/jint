import { readdir, stat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
/**
 * THE shared API route module, mounted by both the dev plugin and the prod server. Paths resolve
 * ONLY inside the requests root; anything traversal-shaped is rejected with 400.
 */
import {
  choiceTierMass,
  handleSeverity,
  isChoiceHandler,
  readChoice,
  type Element,
  type HandlerData,
  type HandlerLevel,
  type Severity,
} from "@jint/contract";
import { runsBase, RUN_PARTIAL_SUFFIX } from "../core/provider/debug.ts";
import { runCost } from "../core/provider/prices.ts";
import { runIdStartMs } from "../core/provider/run-id.ts";
import { findUi } from "../core/ui-registry.ts";
import {
  listClassifications,
  recordClassification,
  type ClassificationRecord,
} from "./classifications.ts";
import {
  applyEdit,
  classifyEdited,
  parseEdit,
  type ClassificationEdit,
  type ClassifyOptions,
  type ClassifyRequest,
} from "./classify.ts";
import { normalizeRequestFile, type RequestFile } from "./request-file.ts";
import { listRules, type RulesResponse } from "./rules.ts";
import type { QuestionSchema } from "../core/types.ts";

export type { RequestFile } from "./request-file.ts";

// filenames and encodings shared across read sites: one name, no drift
const REPORT_FILE = "report.json";
const MANIFEST_FILE = "manifest.json";
const READ_ENCODING = "utf8";
const INVALID_RUN_ID = "invalid run id";
const JSON_SUFFIX = ".json";
const MISSING_ERRNO = "ENOENT";
const HTTP_NOT_FOUND = 404;

export interface ApiOptions extends ClassifyOptions {
  /** Absolute requests root. Defaults to the homedir store (~/.jint/runs). */
  root?: string;
}

export function requestsRoot(options: ApiOptions = {}): string {
  return resolve(options.root ?? runsBase());
}

/** Collapse the homedir prefix to '~' so run labels stay short (the store lives under ~/.jint). */
const collapseHome = (path: string): string => {
  const home = homedir();
  return path === home ? "~" : path.startsWith(home + "/") ? "~" + path.slice(home.length) : path;
};

export interface RunSummary {
  id: string;
  /** When the run started: the manifest's createdAt, else the start its id carries. */
  createdAt: string;
  /** When the run's record last changed, such as a classification filed from the UI. */
  updatedAt: string;
  requests: number;
  /** Distinct rules the run measured (manifest handle snapshot). */
  ruleCount: number;
  /** Absolute config path from manifest.json; null = default rules, or unknown for legacy. */
  configPath: string | null;
  /** The run's source tree (manifest cwd), homedir collapsed to '~'. Absent when unknown. */
  cwd?: string;
  /** Migrated pre-store run: manifest marks it legacy; no cwd/config/report guaranteed. */
  legacy?: boolean;
  /** Wall duration of the run in ms (manifest durationMs); absent on pre-stats runs. */
  durationMs?: number;
  /** Token usage summed across the run's classifier responses; absent on pre-stats runs. */
  usage?: { input: number; output: number; cached?: number };
  /** The model the run asked; absent on runs recorded before the manifest carried it. */
  model?: string;
  /** Input cost in USD at the model's published price; absent when the model is unpriced. */
  cost?: number;
}

export interface RequestItem {
  file: string;
  /** 1-based position in ts order, assigned after parsing. */
  seq: number;
  /** ISO timestamp of the request. */
  ts: string;
  /** True for a one-element call (state carries source); false for a whole-subject call. */
  element: boolean;
  /** Source path the request measured; null when the request carried no path. */
  path: string | null;
  /** The measured element's uuid; null for whole-subject (file-tier) requests. */
  elementId: string | null;
  /** Rule names the request asked, in canonical spelling when the report provides it. */
  rules: string[];
  /** Rule names this request's own questions carry: an element's rules can span several requests. */
  askedRules: string[];
  questionCount: number;
  /** Wall-clock duration, when it can be proven; null rather than an inflated guess. */
  durationMs: number | null;
  /** Highest and lowest noul answer in the request; null when it has none. */
  maxProb: number | null;
  minProb: number | null;
  /** Every noul answer in the request, sorted. Drives histograms. */
  answers: number[];
  /**
   * Provable verdict for the run's rules at this input: finding join first, else the manifest's
   * handle snapshot projected onto the report's classifications. Null = no verdict (never
   * "clean").
   */
  severity: Severity | null;
  /** Per-rule verdicts at this input (span-aware join). Drives per-question answer cards. */
  severities: Record<string, Severity | null>;
}

/**
 * One rule measured against one input (file or element): the atom the grouped table navigates by.
 * Built from the report's classifications, severity joined span-aware (finding first, handle
 * projection second). Empty when the report is degraded/absent - no classifications, no cells.
 */
interface ApiCellBase {
  rule: string;
  /** Bare file path, never carrying an element suffix. */
  file: string;
  /** The measured input verbatim: the bare file path, or that path plus the element suffix. */
  input: string;
  /** The measured subject, from the report's Element projection. Absent = whole-subject (file). */
  element?: Element;
  /** The request file this classification came from (element uuid / file-tier join); direct fetch. */
  requestFile?: string;
  /** The answer cache served this reading: nothing was asked for it in this run. */
  cached?: true;
}

/** A cell with a reading. */
export interface ValuedApiCell extends ApiCellBase {
  /**
   * The rule's own reading: p-space noul, a score index for score handles, and for a choice rule
   * the probability its winning tier holds.
   */
  value: number;
  /** Null = no verdict (never "clean"). */
  severity: Severity | null;
  /** The handle judged the reading and it needs no action. Absent when there is no handle. */
  pass?: true;
  /** A choice reading too close to call: its top tier held less than the handle's ratio. */
  undecided?: true;
  refused?: undefined;
}

/** A refused cell: the model gave no answer, so it has no value and no verdict. */
export interface RefusedApiCell extends ApiCellBase {
  refused: true;
}

export type ApiCell = ValuedApiCell | RefusedApiCell;

/**
 * A choice reading's tier read, for its cell: the probability its winning tier holds, and whether
 * the read was undecided. Undefined when the rule is not a choice rule.
 */
function choiceCellRead(
  handle: HandlerData | undefined,
  choice: string | undefined,
  probabilities: Record<string, number> | undefined,
): Pick<ValuedApiCell, "value" | "undecided"> | undefined {
  if (handle === undefined || !isChoiceHandler(handle) || probabilities === undefined) {
    return undefined;
  }
  const mass = choiceTierMass(handle, probabilities);
  const fired = readChoice(handle, choice, probabilities);
  // an undecided read names its leading tier: the one that fell short of the ratio
  const tier: HandlerLevel =
    fired !== null && fired.undecided !== true
      ? fired.severity
      : fired === null
        ? "pass"
        : (["error", "warn", "pass"] as const).reduce((a, b) => (mass[b] > mass[a] ? b : a));
  const read: Pick<ValuedApiCell, "value" | "undecided"> = { value: mass[tier] };
  if (fired?.undecided === true) read.undecided = true;
  return read;
}

export async function serveApiRequest(
  httpRequest: Request,
  apiOptions: ApiOptions = {},
): Promise<Response | null> {
  const requestUrl = new URL(httpRequest.url);
  if (!requestUrl.pathname.startsWith("/api/")) return null;
  const runsRoot = requestsRoot(apiOptions);
  const pathSegments = requestUrl.pathname.split("/").filter(Boolean);
  if (pathSegments[1] === "rules" && pathSegments.length === 2 && httpRequest.method === "GET")
    return jsonResponse(await rulesResponse(runsRoot));
  if (pathSegments[1] !== "runs") return notFound("no such api route");
  return serveRunsRoute(httpRequest, runsRoot, pathSegments.slice(2), apiOptions);
}

/** Everything under /api/runs: the list, one run, and the addresses and files beneath a run. */
async function serveRunsRoute(
  httpRequest: Request,
  runsRoot: string,
  routeTail: string[],
  apiOptions: ApiOptions,
): Promise<Response> {
  // an address's classifications live under its run: GET lists them, POST classifies an edit and files it
  if (routeTail.length >= 2 && routeTail[routeTail.length - 1] === "classifications") {
    return serveClassifications(httpRequest, runsRoot, routeTail.slice(0, -1), apiOptions);
  }
  // one classification, at its own path: the resource an id link names
  if (routeTail.length >= 3 && routeTail[routeTail.length - 2] === "classifications") {
    return await serveOneClassification(
      httpRequest,
      runsRoot,
      routeTail.slice(0, -2),
      routeTail[routeTail.length - 1]!,
    );
  }
  if (httpRequest.method !== "GET") return notFound("no such api route");
  if (routeTail.length >= 2 && routeTail[routeTail.length - 1] === "original") {
    return serveOriginal(httpRequest, routeTail.slice(0, -1), apiOptions);
  }
  try {
    return await serveRun(runsRoot, routeTail);
  } catch (err) {
    return failureResponse(err);
  }
}

async function serveOriginal(
  httpRequest: Request,
  idSegments: string[],
  apiOptions: ApiOptions,
): Promise<Response> {
  const query = new URL(httpRequest.url).searchParams;
  const [rule, input] = [query.get("rule"), query.get("input")];
  if (rule === null || input === null) return badRequest("rule and input are required");
  try {
    const file = query.get("file") ?? undefined;
    return jsonResponse(
      await readOriginal(idSegments.join("/"), { rule, input, file }, apiOptions),
    );
  } catch (err) {
    if (err instanceof AddressError) return jsonResponse({ error: err.message }, err.status);
    throw err;
  }
}

/** The read routes of one run: the list, its report, one recorded request, or the run itself. */
async function serveRun(runsRoot: string, routeTail: string[]): Promise<Response> {
  if (routeTail.length === 0) return jsonResponse(await listRuns(runsRoot));
  const lastSegment = routeTail[routeTail.length - 1]!;
  // a missing report is a first-class absence, never an error
  if (lastSegment === "report" && routeTail.length >= 2) {
    const reportDir = resolveRunDir(runsRoot, routeTail.slice(0, -1));
    if (reportDir === null) return badRequest(INVALID_RUN_ID);
    try {
      return jsonResponse(await readStoredReport(reportDir));
    } catch (err) {
      if (isMissingFileError(err)) return jsonResponse({ absent: true });
      throw err;
    }
  }
  if (routeTail.length >= 3 && routeTail[routeTail.length - 2] === "requests") {
    return serveRunRequest(runsRoot, routeTail.slice(0, -2), routeTail[routeTail.length - 1]!);
  }
  const runDir = resolveRunDir(runsRoot, routeTail);
  if (runDir === null) return badRequest(INVALID_RUN_ID);
  return jsonResponse(await getRun(runsRoot, runDir, routeTail.join("/")));
}

/** A failed read: a missing file is a 404, anything else a 500 that carries its cause. */
function failureResponse(err: unknown): Response {
  // a dropped cause turns a debuggable failure into a mystery: the original error travels
  if (isMissingFileError(err))
    return jsonResponse(
      { error: "not found", detail: err instanceof Error ? err.message : String(err) },
      HTTP_NOT_FOUND,
    );
  return errorResponse(err, 500);
}

function errorResponse(err: unknown, status: number): Response {
  const cause = err instanceof Error && err.cause !== undefined ? errorChain(err.cause) : undefined;
  return jsonResponse({ error: errorMessage(err), cause }, status);
}

/** Serve one recorded request file of a run; the file name may never leave the run dir. */
async function serveRunRequest(
  runsRoot: string,
  idSegments: string[],
  fileName: string,
): Promise<Response> {
  const runDir = resolveRunDir(runsRoot, idSegments);
  if (runDir === null) return badRequest(INVALID_RUN_ID);
  const requestPath = safeJoin(runDir, fileName);
  if (requestPath === null) return badRequest("invalid request file");
  try {
    return jsonResponse(
      normalizeRequestFile(JSON.parse(await readFile(requestPath, READ_ENCODING))),
    );
  } catch (err) {
    if (isMissingFileError(err)) return notFound("request not found");
    throw err;
  }
}

/** The error's own code property, when it carries one. */
function errorCode(err: unknown): string {
  return err instanceof Error && "code" in err ? String((err as { code: unknown }).code) : "";
}

/** True when the error is a missing file — the one case absence is the answer, not a failure. */
function isMissingFileError(err: unknown): boolean {
  return errorCode(err) === MISSING_ERRNO;
}

/** A failure and each cause beneath it, outermost first. */
function errorChain(err: unknown): string {
  const messages: string[] = [];
  for (let link = err; link !== undefined; link = link instanceof Error ? link.cause : undefined)
    messages.push(errorMessage(link));
  return messages.join(": ");
}

/** The rules read with its config failure flattened to the message the page shows. */
async function rulesResponse(runsRoot: string): Promise<RulesResponse> {
  const { configFailure, ...read } = await listRules(runsRoot);
  return configFailure === undefined ? read : { ...read, configError: errorChain(configFailure) };
}

/** One line from a thrown value of unknown shape (a non-Error carries only its own text). */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// --- helpers ---------------------------------------------------------------

async function serveClassifications(
  httpRequest: Request,
  runsRoot: string,
  idSegments: string[],
  apiOptions: ApiOptions,
): Promise<Response> {
  const runDir = resolveRunDir(runsRoot, idSegments);
  if (runDir === null) return badRequest(INVALID_RUN_ID);
  if (!(await runDirExists(runDir))) return notFound("no such run");
  if (httpRequest.method === "GET") return listedClassifications(httpRequest, runDir);
  if (httpRequest.method !== "POST") return notFound("no such api route");
  return (
    refusedPost(httpRequest) ??
    filedClassification(await postedEdit(httpRequest), idSegments.join("/"), apiOptions)
  );
}

async function serveOneClassification(
  httpRequest: Request,
  runsRoot: string,
  idSegments: string[],
  classificationId: string,
): Promise<Response> {
  if (httpRequest.method !== "GET") return notFound("no such api route");
  const runDir = resolveRunDir(runsRoot, idSegments);
  if (runDir === null) return badRequest(INVALID_RUN_ID);
  const report = await readStoredReport(runDir);
  const readings = (report.classifications ?? []) as { id?: unknown }[];
  const found = readings.find((reading) => reading.id === classificationId);
  return found === undefined ? notFound("no such classification") : jsonResponse(found);
}

async function listedClassifications(httpRequest: Request, runDir: string): Promise<Response> {
  const query = new URL(httpRequest.url).searchParams;
  const [rule, input] = [query.get("rule"), query.get("input")];
  if (rule === null || input === null) return badRequest("rule and input are required");
  return jsonResponse({ classifications: await listClassifications(runDir, rule, input) });
}

/**
 * Classifying an edit spends the caller's API key, so only a same-origin JSON request may: a JSON
 * content type forces a CORS preflight, and the Origin check refuses a foreign page that reaches
 * the loopback port anyway.
 */
function refusedPost(httpRequest: Request): Response | null {
  const origin = httpRequest.headers.get("origin");
  if (origin !== null && new URL(origin).host !== httpRequest.headers.get("host"))
    return jsonResponse({ error: "cross-origin request refused" }, 403);
  if (!httpRequest.headers.get("content-type")?.startsWith("application/json"))
    return badRequest("content-type must be application/json");
  return null;
}

interface PostedEdit {
  rule: string;
  input: string;
  edit: Exclude<ReturnType<typeof parseEdit>, string>;
}

async function postedEdit(httpRequest: Request): Promise<PostedEdit | string> {
  let body: unknown;
  try {
    body = await httpRequest.json();
  } catch (err) {
    return `the body is not JSON: ${errorChain(err)}`;
  }
  const { rule, input, ...rest } = (body ?? {}) as Record<string, unknown>;
  if (typeof rule !== "string" || typeof input !== "string")
    return "rule and input must be strings";
  const edit = parseEdit(rest);
  return typeof edit === "string" ? edit : { rule, input, edit };
}

async function filedClassification(
  posted: PostedEdit | string,
  runId: string,
  apiOptions: ApiOptions,
): Promise<Response> {
  if (typeof posted === "string") return badRequest(posted);
  const { rule, input, edit } = posted;
  try {
    const classification = await reclassify(runId, { rule, input }, edit, {
      ...apiOptions,
      by: "user",
    });
    return jsonResponse({ classification });
  } catch (err) {
    return errorResponse(err, err instanceof AddressError ? err.status : 502);
  }
}

/**
 * A request about an address the caller can fix: the status is the HTTP one the run UI answers
 * with.
 */
export class AddressError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * The original classification of an address, as its run recorded it: the request that read it and
 * its own question and answer.
 */
export interface OriginalRead {
  /** The run's row for the request: its path, element and per-rule severities. */
  result: RequestItem;
  /** The recorded request file, normalized. */
  request: RequestFile;
  /**
   * The classification's own question and answer inside the request; null when the request lacks
   * the rule.
   */
  classification: { key: string; question: QuestionSchema; answer: unknown } | null;
}

export async function readOriginal(
  runId: string,
  address: { rule: string; input: string; file?: string },
  options: ApiOptions = {},
): Promise<OriginalRead> {
  const root = requestsRoot(options);
  const runDir = resolveRunDir(root, runId.split("/"));
  if (runDir === null) throw new AddressError(INVALID_RUN_ID, 400);
  if (!(await runDirExists(runDir))) throw new AddressError("no such run", HTTP_NOT_FOUND);
  const run = (await getRun(root, runDir, runId)) as { results: RequestItem[]; cells?: ApiCell[] };
  const [path, span] = [
    address.input.split("#")[0]!,
    address.input.includes("#") ? address.input.split("#")[1]! : null,
  ];
  const cellFile = run.cells?.find(
    (c) => c.rule === address.rule && c.input === address.input,
  )?.requestFile;
  const result =
    run.results.find((r) => r.file === address.file) ??
    run.results.find((r) => r.file === cellFile) ??
    // element identity is exact; a bare-path address prefers the file-tier request, and among an
    // element's requests the one that asked this rule
    run.results.find(
      (r) =>
        r.path === path &&
        (span !== null ? r.elementId === span : !r.element) &&
        r.askedRules.includes(address.rule),
    ) ??
    run.results.find(
      (r) => r.path === path && (span !== null ? r.elementId === span : !r.element),
    ) ??
    run.results.find((r) => r.path === path);
  if (result === undefined)
    throw new AddressError(
      `no recorded request for ${address.rule} at ${address.input}`,
      HTTP_NOT_FOUND,
    );
  const request = normalizeRequestFile(
    JSON.parse(await readFile(join(runDir, result.file), READ_ENCODING)),
  );
  const entry = Object.entries(request.request?.questions ?? {}).find(
    ([key]) => (key.match(/^(.*) in (.+)$/)?.[1] ?? key) === address.rule,
  );
  return {
    result,
    request,
    classification:
      entry === undefined
        ? null
        : {
            key: entry[0],
            question: entry[1] as QuestionSchema,
            answer: request.response?.answers?.[entry[0]],
          },
  };
}

/**
 * THE way to classify an edit of a recorded address, for every actor: the run UI (user) and the CLI
 * (agent) both call this. It reads the original through readOriginal, lays the edit over its
 * question and state, asks the classifier once, and files the answer under the run as that
 * address's next classification, recording who filed it.
 */
/** The reading a classification id names, from the run's written report; null when it holds none. */
export async function readClassification(
  runId: string,
  classificationId: string,
  options: ApiOptions = {},
): Promise<{ rule: string; input: string; element?: Element } | null> {
  const root = requestsRoot(options);
  const runDir = resolveRunDir(root, runId.split("/"));
  if (runDir === null) throw new AddressError(INVALID_RUN_ID, 400);
  const report = await readStoredReport(runDir);
  const readings = (report.classifications ?? []) as {
    id?: unknown;
    rule?: unknown;
    input?: unknown;
    element?: Element;
  }[];
  const found = readings.find((reading) => reading.id === classificationId);
  if (found === undefined || typeof found.rule !== "string" || typeof found.input !== "string")
    return null;
  return { rule: found.rule, input: found.input, element: found.element };
}

/**
 * Reclassify one reading. The address is the reading's id where one is known, so the rule, the
 * input and the element come from the report and never from a caller retyping them.
 */
export async function reclassify(
  runId: string,
  address: { rule: string; input: string } | { classification: string },
  edit: ClassificationEdit,
  options: ApiOptions & { by: NonNullable<ClassificationRecord["by"]> },
): Promise<ClassificationRecord> {
  const resolved =
    "classification" in address
      ? await readClassification(runId, address.classification, options)
      : null;
  if ("classification" in address && resolved === null)
    throw new AddressError(`no such classification: ${address.classification}`, HTTP_NOT_FOUND);
  const at = resolved ?? (address as { rule: string; input: string });
  const { request, classification: recorded } = await readOriginal(runId, at, options);
  const state = request.request?.state;
  if (recorded === null || state === undefined)
    throw new AddressError(
      `no recorded classification for ${at.rule} at ${at.input}`,
      HTTP_NOT_FOUND,
    );
  const original: ClassifyRequest = {
    state: { path: state.path, content: state.content, source: state.source },
    question: recorded.question,
  } as ClassifyRequest;
  const edited = applyEdit(original, edit);
  if (typeof edited === "string") throw new AddressError(edited, 400);
  const { answer, sent } = await classifyEdited(edited, options);
  const runDir = resolveRunDir(requestsRoot(options), runId.split("/"))!;
  return recordClassification(runDir, { ...edited, ...at, answer, sent, by: options.by });
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const badRequest = (message: string) => jsonResponse({ error: message }, 400);
const notFound = (message: string) => jsonResponse({ error: message }, HTTP_NOT_FOUND);

/**
 * Resolve name against base, allowing ONLY a single direct child (no traversal, no subdirectory
 * escapes). Returns null when the name classifications to leave the base.
 */
function safeJoin(base: string, name: string): string | null {
  if (name.includes("/") || name.includes("\\") || name.includes("\0") || name.startsWith("."))
    return null;
  const full = resolve(join(base, name));
  const baseWithSep = resolve(base) + sep;
  if (!full.startsWith(baseWithSep)) return null;
  return full;
}

function resolveRunDir(root: string, idSegments: string[]): string | null {
  const isOneSegment = idSegments.length === 1;
  return isOneSegment ? safeJoin(root, idSegments[0]!) : null;
}

function isRequestFile(name: string): boolean {
  return /^\d{13}-/.test(name) && name.endsWith(JSON_SUFFIX);
}

async function filesInRunDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err) {
    if (isMissingFileError(err)) return [];
    throw new Error(`cannot list run directory ${dir}`, { cause: err });
  }
}

export async function collectRunDirsWithRequests(
  runsRoot: string,
  dirEntries: string[],
): Promise<{ id: string; dir: string }[]> {
  const runDirs: { id: string; dir: string }[] = [];
  await Promise.all(
    dirEntries.map(async (entryName) => {
      // a staged run is not a run: it is never listed, however far its writes got
      if (entryName.endsWith(RUN_PARTIAL_SUFFIX)) return;
      const dir = join(runsRoot, entryName);
      if ((await filesInRunDir(dir)).some(isRequestFile)) runDirs.push({ id: entryName, dir });
    }),
  );
  return runDirs;
}

async function runDirExists(runDir: string): Promise<boolean> {
  try {
    await stat(runDir);
    return true;
  } catch (err) {
    if (isMissingFileError(err)) return false;
    throw new Error(`cannot read run directory ${runDir}`, { cause: err });
  }
}

/**
 * A run's start: its manifest's createdAt, or, while the run is still recording and has no
 * manifest, the start its id carries.
 */
function startOf(runId: string, createdAt: string | undefined): string {
  if (createdAt !== undefined) return createdAt;
  const startMs = runIdStartMs(runId);
  if (startMs === null) throw new Error(`run ${runId} has no createdAt and its id is not a UUIDv7`);
  return new Date(startMs).toISOString();
}

async function readRunSummary(runId: string, runDir: string): Promise<RunSummary> {
  const [dirStats, dirFiles, manifestJson] = await Promise.all([
    stat(runDir),
    readdir(runDir),
    // a manifest-less run still lists: absence of config is data, not a defect
    readFile(join(runDir, MANIFEST_FILE), READ_ENCODING).catch((err: unknown) => {
      if (isMissingFileError(err)) return "{}";
      throw err;
    }),
  ]);
  // a manifest-less run reads as unknown-config; a malformed one is a real error and surfaces
  const manifest = JSON.parse(manifestJson) as {
    createdAt?: string;
    updatedAt?: string;
    configPath?: string;
    cwd?: string;
    legacy?: boolean;
    handles?: Record<string, HandlerData>;
    durationMs?: number;
    usage?: { input: number; output: number; cached?: number };
    model?: string;
  };
  return {
    id: runId,
    createdAt: startOf(runId, manifest.createdAt),
    updatedAt: manifest.updatedAt ?? dirStats.mtime.toISOString(),
    requests: dirFiles.filter(
      (name) => name.endsWith(JSON_SUFFIX) && name !== REPORT_FILE && name !== MANIFEST_FILE,
    ).length,
    ruleCount: Object.keys(manifest.handles ?? {}).length,
    configPath: manifest?.configPath ?? null,
    cwd: manifest?.cwd !== undefined ? collapseHome(manifest.cwd) : undefined,
    legacy: manifest?.legacy === true,
    durationMs: manifest?.durationMs,
    usage: manifest?.usage,
    model: manifest?.model,
    cost: runCost(manifest?.model, manifest?.usage),
  };
}

async function listRuns(runsRoot: string): Promise<{ runs: RunSummary[] }> {
  try {
    const entries = await readdir(runsRoot, { withFileTypes: true });
    const dirNames = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    const candidates = await collectRunDirsWithRequests(runsRoot, dirNames);
    const runs = await Promise.all(candidates.map(({ id, dir }) => readRunSummary(id, dir)));
    runs.sort((a, b) => b.id.localeCompare(a.id));
    return { runs };
  } catch (err) {
    // Missing/unreadable root: absence is data, not an error. The runs list contract is
    // ALWAYS an array; an empty one renders as the friendly hint client-side. No path leak.
    const code = errorCode(err);
    if (code === MISSING_ERRNO || code === "ENOTDIR") return { runs: [] };
    throw new Error(`cannot list runs in ${runsRoot}`, { cause: err });
  }
}

/**
 * A run as `jint runs list` names it: its summary, and the address of its view while a UI serves
 * the store.
 */
export interface RecentRun extends RunSummary {
  url?: string;
}

/**
 * The store's newest `last` completed runs, newest first: a directory is a run only once it holds
 * report.json. A staged `<id>.partial` never does (and is never listed), so a crashed run cannot
 * present as an empty page. Each carries its view's url when a UI serves the store.
 */
export async function recentRuns(last: number, options: ApiOptions = {}): Promise<RecentRun[]> {
  const root = requestsRoot(options);
  const { runs } = await listRuns(root);
  const complete = await Promise.all(
    runs.map(async (run) =>
      (await filesInRunDir(join(root, run.id))).includes(REPORT_FILE) ? run : null,
    ),
  );
  const ui = await findUi(root);
  const newest = complete.filter((run): run is RunSummary => run !== null).slice(0, last);
  if (ui === null) return newest;
  return newest.map((run) => ({ ...run, url: new URL(`runs/${run.id}`, ui).href }));
}

/** One report classification as the run view joins it: a value read, or a refusal with none. */
type Reading =
  | {
      rule: string;
      value: number;
      choice?: string;
      probabilities?: Record<string, number>;
      element?: Element;
      cached?: true;
      refused?: undefined;
    }
  | { rule: string; element?: Element; cached?: true; refused: true };

function cellSeverity(
  classificationInput: string,
  ruleName: string,
  findingSeverity: Map<string, Map<string, Severity>>,
  readingsByInput: Map<string, Reading[]>,
  handlesByRule: Record<string, HandlerData> | null,
): Severity | null {
  // the report's own finding wins; otherwise the handle snapshot projects the reading
  const direct = findingSeverity.get(classificationInput)?.get(ruleName);
  if (direct !== undefined) return direct;
  const handle = handlesByRule?.[ruleName];
  if (handle === undefined) return null;
  for (const reading of readingsByInput.get(classificationInput) ?? []) {
    if (reading.refused || reading.rule !== ruleName) continue;
    const severity = handleSeverity(reading.value, handle, reading.choice, reading.probabilities);
    if (severity !== null) return severity;
  }
  return null;
}

async function readManifestHandles(
  dir: string,
): Promise<{ handles: Record<string, HandlerData> | null; legacy: boolean }> {
  try {
    const manifest = JSON.parse(await readFile(join(dir, MANIFEST_FILE), READ_ENCODING)) as {
      handles?: Record<string, HandlerData>;
      legacy?: boolean;
    };
    return {
      handles:
        manifest.handles && Object.keys(manifest.handles).length > 0 ? manifest.handles : null,
      legacy: manifest.legacy === true,
    };
  } catch (err) {
    // A missing manifest is a normal legacy run, not a defect; only a present-but-unreadable file
    // warns, so serving a pre-store run never drags the server log with it.
    if (!isMissingFileError(err)) {
      process.emitWarning(`jint: unreadable manifest in ${dir}: ${errorMessage(err)}`);
    }
    return { handles: null, legacy: false };
  }
}

async function readReportFacts(dir: string): Promise<{
  findingSev: Map<string, Map<string, Severity>>;
  pathRules: Map<string, string[]> | null;
  pathValues: Map<string, Reading[]> | null;
  classificationCount: number;
}> {
  const findingSev = new Map<string, Map<string, Severity>>();
  let pathRules: Map<string, string[]> | null = null;
  let pathValues: Map<string, Reading[]> | null = null;
  let classificationCount = 0;
  try {
    const report = (await readStoredReport(dir)) as {
      classifications?: {
        input: string;
        rule: string;
        value?: number;
        refused?: boolean;
        cached?: true;
        choice?: string;
        probabilities?: Record<string, number>;
        element?: Element;
      }[];
      findings?: { input: string; rule: string; severity: Severity }[];
    };
    for (const f of report.findings ?? []) {
      const byRule = findingSev.get(f.input) ?? new Map<string, Severity>();
      byRule.set(f.rule, f.severity);
      findingSev.set(f.input, byRule);
    }
    pathRules = new Map();
    pathValues = new Map();
    for (const m of report.classifications ?? []) {
      classificationCount += 1;
      const path = m.input.split("#")[0]!;
      const arr = pathRules.get(path);
      if (arr) {
        if (!arr.includes(m.rule)) arr.push(m.rule);
      } else pathRules.set(path, [m.rule]);
      const entry: Reading | null = m.refused
        ? { rule: m.rule, element: m.element, cached: m.cached, refused: true }
        : typeof m.value === "number"
          ? {
              rule: m.rule,
              value: m.value,
              choice: m.choice,
              probabilities: m.probabilities,
              element: m.element,
              cached: m.cached,
            }
          : null;
      if (entry !== null) {
        const vals = pathValues.get(m.input);
        if (vals) vals.push(entry);
        else pathValues.set(m.input, [entry]);
      }
    }
  } catch (err) {
    process.emitWarning(new Error(`jint: unreadable report in ${dir}`, { cause: err }));
    return { findingSev, pathRules: null, pathValues: null, classificationCount: 0 };
  }
  return { findingSev, pathRules, pathValues, classificationCount };
}

/**
 * The report facts the run view needs, already guarded. A missing report file means no facts at
 * all; a present-but-torn report falls back to question-key parsing and reports itself degraded,
 * which is the caller's signal that the report is a fragment, not an authority.
 */
async function reportFactsFor(
  dir: string,
  reportFile: boolean,
  requestCount: number,
): Promise<{
  pathRules: Map<string, string[]> | null;
  pathValues: Map<string, Reading[]> | null;
  findingSev: Map<string, Map<string, Severity>>;
  degraded: boolean;
}> {
  const noFacts = {
    pathRules: null,
    pathValues: null,
    findingSev: new Map<string, Map<string, Severity>>(),
    degraded: false,
  };
  if (!reportFile) return noFacts;
  const facts = await readReportFacts(dir);
  // Torn-write guard: the engine writes report.json atomically, but an old or mid-copy report can
  // still be a fragment. A report with fewer classifications than requests is not authoritative -
  // fall back to question-key parsing and say so. The specific failure this catches: a
  // 6-classification fragment shadowing every row's rule as the bare-path file classification.
  if (facts.pathRules === null || facts.classificationCount < requestCount * 0.5) {
    return { ...noFacts, degraded: true };
  }
  return {
    pathRules: facts.pathRules,
    pathValues: facts.pathValues,
    findingSev: facts.findingSev,
    degraded: false,
  };
}

export async function readStoredReport(dir: string): Promise<Record<string, unknown>> {
  const report = JSON.parse(await readFile(join(dir, REPORT_FILE), READ_ENCODING)) as Record<
    string,
    unknown
  >;
  if (report.classifications === undefined && report.measurements !== undefined) {
    const { measurements, ...rest } = report;
    return { ...rest, classifications: measurements };
  }
  return report;
}

/**
 * One request file to one summary row, or null when the file is unreadable. seq stays 0 here: the
 * caller numbers rows after sorting them into ts order.
 */
type RequestQuestions = NonNullable<NonNullable<RequestFile["request"]>["questions"]>;
type RequestAnswers = NonNullable<NonNullable<RequestFile["response"]>["answers"]>;

function answerProbabilities(answers: RequestAnswers, questions: RequestQuestions): number[] {
  return Object.entries(answers)
    .map(([key, a]) => {
      if (typeof a?.noul === "number") return a.noul;
      if (typeof a?.choice === "string") return a.probabilities?.[a.choice] ?? null;
      const levels = questions[key]?.criteria;
      if (typeof a?.score === "number" && Array.isArray(levels) && levels.length > 1) {
        return a.score / (levels.length - 1);
      }
      return null;
    })
    .filter((n): n is number => n !== null);
}

function firstString(...candidates: unknown[]): string | null {
  for (const candidate of candidates) if (typeof candidate === "string") return candidate;
  return null;
}

function requestIdentity(
  requestFile: RequestFile,
  questions: RequestQuestions,
  kinds: Map<string, string>,
): { statePath: string | null; elementId: string | null; rules: string[] } {
  const state = requestFile.request?.state ?? {};
  const statePath = firstString(requestFile.path, state.path);
  let elementId = firstString(requestFile.id, state.id);
  const rules: string[] = [];
  for (const [key, question] of Object.entries(questions)) {
    const m = key.match(/^(.+?) in (.+)$/);
    const rule = m ? m[1]! : key;
    rules.push(rule);
    if (m && elementId === null) elementId = m[2]!;
    if (typeof question?.type === "string") kinds.set(rule, question.type);
  }
  return { statePath, elementId, rules };
}

const SEVERITY_RANK: Record<Severity, number> = { warn: 1, error: 2 };

function requestSeverities(
  ruleNames: string[],
  keys: string[],
  findingSev: Map<string, Map<string, Severity>>,
  pathValues: Map<string, Reading[]> | null,
  handles: Record<string, HandlerData> | null,
): { severities: Record<string, Severity | null>; severity: Severity | null } {
  const joined = (rule: string): Severity | null => {
    for (const key of keys) {
      const sev = findingSev.get(key)?.get(rule);
      if (sev !== undefined) return sev;
    }
    return null;
  };
  const projected = (rule: string): Severity | null => {
    if (handles === null) return null;
    for (const key of keys) {
      for (const reading of pathValues?.get(key) ?? []) {
        if (reading.refused || reading.rule !== rule) continue;
        const handle = handles[rule];
        if (handle === undefined) continue;
        const s = handleSeverity(reading.value, handle, reading.choice, reading.probabilities);
        if (s !== null) return s;
      }
    }
    return null;
  };
  const severities: Record<string, Severity | null> = {};
  let severity: Severity | null = null;
  for (const rule of ruleNames) {
    const s = joined(rule) ?? projected(rule);
    severities[rule] = s;
    if (s !== null && (severity === null || SEVERITY_RANK[s] > SEVERITY_RANK[severity]))
      severity = s;
  }
  return { severities, severity };
}

const MAX_PLAUSIBLE_CALL_MS = 60_000;

function requestDurationMs(requestFile: RequestFile, mtimeMs: number): number | null {
  if (typeof requestFile.durationMs === "number") return requestFile.durationMs;
  if (!Number.isFinite(mtimeMs) || requestFile.ts === undefined) return null;
  const started = Date.parse(requestFile.ts);
  if (Number.isNaN(started)) return null;
  const ms = Math.max(0, Math.round(mtimeMs - started));
  return ms > MAX_PLAUSIBLE_CALL_MS ? null : ms;
}

async function readRequestRow(
  dir: string,
  file: string,
  pathRules: Map<string, string[]> | null,
  pathValues: Map<string, Reading[]> | null,
  findingSev: Map<string, Map<string, Severity>>,
  handles: Record<string, HandlerData> | null,
  kinds: Map<string, string>,
): Promise<RequestItem | null> {
  try {
    const [text, st] = await Promise.all([
      readFile(join(dir, file), READ_ENCODING),
      stat(join(dir, file)),
    ]);
    const requestFile: RequestFile = normalizeRequestFile(JSON.parse(text));
    const questions = requestFile.request?.questions ?? {};
    const probs = answerProbabilities(requestFile.response?.answers ?? {}, questions);
    const { statePath, elementId, rules } = requestIdentity(requestFile, questions, kinds);
    const canonical =
      pathRules !== null && statePath !== null ? pathRules.get(statePath) : undefined;
    const ruleNames = canonical ?? [...new Set(rules)];
    const keys =
      statePath === null
        ? []
        : elementId === null
          ? [statePath]
          : [`${statePath}#${elementId}`, statePath];
    const { severities, severity } = requestSeverities(
      ruleNames,
      keys,
      findingSev,
      pathValues,
      handles,
    );
    return {
      file,
      seq: 0,
      ts: requestFile.ts ?? "",
      // a run recorded before the kind was: its state's shape tells
      element:
        requestFile.kind === "elements" ||
        (requestFile.kind === undefined && typeof requestFile.request?.state?.source === "string"),
      path: statePath,
      elementId,
      rules: ruleNames,
      askedRules: [...new Set(rules)],
      questionCount: Object.keys(questions).length,
      durationMs: requestDurationMs(requestFile, st.mtimeMs),
      maxProb: probs.length ? Math.max(...probs) : null,
      minProb: probs.length ? Math.min(...probs) : null,
      answers: probs.sort((x, y) => x - y),
      severity,
      severities,
    };
  } catch (err) {
    process.emitWarning(
      new Error(`jint: unreadable request file ${file} in ${dir}`, { cause: err }),
    );
    return null;
  }
}

/**
 * The key of one rule's request at one input: a cached and a live rule on one element are two
 * files.
 */
const ruleAt = (input: string, rule: string): string => `${input}\n${rule}`;

function requestFilesByAddress(rows: RequestItem[]): {
  byRule: Map<string, string>;
  byElement: Map<string, string>;
  byFile: Map<string, string>;
} {
  const byRule = new Map<string, string>();
  const byElement = new Map<string, string>();
  const byFile = new Map<string, string>();
  for (const row of rows) {
    if (row.path === null) continue;
    const input = row.element ? `${row.path}#${row.elementId}` : row.path;
    for (const rule of row.askedRules) byRule.set(ruleAt(input, rule), row.file);
    if (row.element) byElement.set(input, row.file);
    else byFile.set(row.path, row.file);
  }
  return { byRule, byElement, byFile };
}

function buildCells(
  rows: RequestItem[],
  findingSev: Map<string, Map<string, Severity>>,
  pathValues: Map<string, Reading[]> | null,
  handles: Record<string, HandlerData> | null,
): ApiCell[] {
  const cells: ApiCell[] = [];
  if (pathValues === null) return cells;
  const { byRule, byElement, byFile } = requestFilesByAddress(rows);
  for (const [input, entries] of pathValues) {
    const file = input.split("#")[0]!;
    const inputFile = (input.includes("#") ? byElement.get(input) : undefined) ?? byFile.get(file);
    for (const reading of entries) {
      const { rule, element } = reading;
      const requestFile = byRule.get(ruleAt(input, rule)) ?? inputFile;
      if (reading.refused) {
        cells.push({
          rule,
          file,
          input,
          element,
          requestFile,
          cached: reading.cached,
          refused: true,
        });
        continue;
      }
      const { value, choice, probabilities } = reading;
      const cell: ValuedApiCell = {
        rule,
        file,
        input,
        element,
        requestFile,
        cached: reading.cached,
        value,
        severity: cellSeverity(input, rule, findingSev, pathValues, handles),
        ...choiceCellRead(handles?.[rule], choice, probabilities),
      };
      if (cell.severity === null && cell.undecided !== true && handles?.[rule] !== undefined) {
        cell.pass = true;
      }
      cells.push(cell);
    }
  }
  return cells;
}

export async function getRun(root: string, dir: string, id: string): Promise<object> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(JSON_SUFFIX));
  const reportFile = files.includes(REPORT_FILE);
  const requestFiles = files.filter((f) => f !== REPORT_FILE && f !== MANIFEST_FILE);
  const { handles, legacy: manifestLegacy } = await readManifestHandles(dir);
  const {
    pathRules,
    pathValues,
    findingSev,
    degraded: reportDegraded,
  } = await reportFactsFor(dir, reportFile, requestFiles.length);
  const kinds = new Map<string, string>();
  const rows = await Promise.all(
    requestFiles.map((file) =>
      readRequestRow(dir, file, pathRules, pathValues, findingSev, handles, kinds),
    ),
  );
  const resultRows = rows.filter((row): row is RequestItem => row !== null);
  resultRows.sort((x, y) => x.ts.localeCompare(y.ts) || x.file.localeCompare(y.file));
  resultRows.forEach((row, i) => (row.seq = i + 1));
  return {
    id,
    requestCount: resultRows.length,
    hasReport: reportFile,
    results: resultRows,
    handles: handles ?? {},
    kinds: Object.fromEntries(kinds),
    cells: buildCells(resultRows, findingSev, pathValues, handles),
    reportDegraded,
    legacy: manifestLegacy,
  };
}
