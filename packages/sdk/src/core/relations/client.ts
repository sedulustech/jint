/**
 * One language server, spoken to over stdio with the official JSON-RPC transport. The client owns
 * the process, the initialize/initialized handshake, the position encoding the server chose, and
 * the end of the conversation.
 *
 * Requests are serialized: a language server answers in its own order and a run needs a stable one,
 * so the next request leaves only when the previous answer (or failure) is in. Every failure names
 * the method it came from, because a silent empty answer is what a caller cannot act on.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  createMessageConnection,
  ResponseError,
  StreamMessageReader,
  StreamMessageWriter,
  type MessageConnection,
} from "vscode-jsonrpc/node";
import {
  ErrorCodes,
  PositionEncodingKind,
  type InitializeParams,
  type InitializeResult,
  type ServerCapabilities,
} from "vscode-languageserver-protocol";
import { COVERAGE_ACTION_MESSAGE } from "../coverage.ts";
import type { PositionEncoding } from "./position.ts";
import type { ServerSpec } from "./servers.ts";

/** What the server said it is, recorded with the run it served. */
export interface ServerInfo {
  readonly name: string;
  readonly version?: string;
}

/** A failure of the conversation, always naming the method it belonged to. */
export class LspError extends Error {
  readonly method?: string;
  constructor(message: string, options: { cause?: unknown; method?: string } = {}) {
    super(message, options);
    this.name = "LspError";
    if (options.method !== undefined) this.method = options.method;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** The encodings jint offers, in the order it prefers them when the server lists both. */
const OFFERED: readonly PositionEncoding[] = ["utf-8", "utf-16"];

const SERVER_LABEL = "language server";

/** The server's one chosen encoding; a server that names none keeps the mandatory default. */
function negotiate(chosen: string | undefined): PositionEncoding {
  return chosen === PositionEncodingKind.UTF8 ? "utf-8" : "utf-16";
}

function exitError(method: string, code: number | null, signal: string | null): LspError {
  const how = signal === null ? `exit code ${String(code)}` : `signal ${signal}`;
  return new LspError(
    `the ${SERVER_LABEL} exited (${how}) before it answered "${method}" - ${COVERAGE_ACTION_MESSAGE}`,
    { method },
  );
}

function requestError(method: string, thrown: unknown): LspError {
  if (thrown instanceof ResponseError) {
    const detail = `"${method}" (${String(thrown.code)}: ${thrown.message})`;
    if (thrown.code === ErrorCodes.MethodNotFound) {
      return new LspError(`the ${SERVER_LABEL} does not implement ${detail}`, {
        cause: thrown,
        method,
      });
    }
    return new LspError(`the ${SERVER_LABEL} failed ${detail}`, { cause: thrown, method });
  }
  const message = thrown instanceof Error ? thrown.message : String(thrown);
  return new LspError(`the ${SERVER_LABEL} failed "${method}": ${message}`, {
    cause: thrown,
    method,
  });
}

/** One message connection to one spawned server. */
export class LspClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly connection: MessageConnection;
  private readonly inflight = new Set<(error: LspError) => void>();
  private closed: LspError | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private lastMethod: string | undefined;
  /** The workspace folder the handshake announced; a server may ask for it later. */
  private root: string | undefined = undefined;

  /** What the server reported about itself, once it has answered initialize. */
  serverInfo: ServerInfo | undefined;

  /** What the server can answer; the initialize result's capabilities, verbatim. */
  capabilities: ServerCapabilities = {};

  /** The encoding positions are counted in, as negotiated at initialize. */
  encoding: PositionEncoding = "utf-16";

  private constructor(spec: ServerSpec) {
    this.child = spawn(spec.command, [...spec.args], { stdio: ["pipe", "pipe", "pipe"] });
    // An unread stderr pipe fills and blocks the very server it belongs to.
    this.child.stderr.on("data", () => undefined);
    this.connection = createMessageConnection(
      new StreamMessageReader(this.child.stdout),
      new StreamMessageWriter(this.child.stdin),
    );
    this.serveServerRequests();
    this.connection.onError(() => undefined);
    this.connection.onClose(() =>
      this.fail(
        new LspError(
          `the ${SERVER_LABEL} closed its connection before it answered "${this.lastMethod ?? "the request"}" - ${COVERAGE_ACTION_MESSAGE}`,
        ),
      ),
    );
    this.child.on("error", (error) => {
      this.fail(
        new LspError(`the ${SERVER_LABEL} could not start: ${error.message}`, { cause: error }),
      );
    });
    this.child.on("exit", (code, signal) => {
      this.fail(exitError(this.lastMethod ?? "the request", code, signal));
    });
  }

  static connect(spec: ServerSpec): LspClient {
    const client = new LspClient(spec);
    client.connection.listen();
    return client;
  }

  /** The spec forbids any other request until this one answers, so the handshake comes first. */
  async initialize(rootUri: string): Promise<InitializeResult> {
    const params: InitializeParams = {
      processId: process.pid,
      rootUri,
      workspaceFolders: [
        { uri: rootUri, name: rootUri.split("/").filter(Boolean).at(-1) ?? rootUri },
      ],
      capabilities: { general: { positionEncodings: [...OFFERED] } },
    };
    this.root = rootUri;
    const result = await this.request<InitializeResult>("initialize", params);
    this.capabilities = result.capabilities;
    if (result.serverInfo !== undefined) {
      this.serverInfo = { name: result.serverInfo.name, version: result.serverInfo.version };
    }
    this.encoding = negotiate(result.capabilities.positionEncoding);
    this.notify("initialized", {});
    return result;
  }

  /** One request, queued behind every earlier one. */
  request<R>(method: string, params: unknown): Promise<R> {
    const run = this.queue.then(() => this.send<R>(method, params));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  notify(method: string, params: unknown): void {
    if (this.closed !== null) return;
    this.connection.sendNotification(method, params);
  }

  /**
   * End the conversation: shutdown, then exit, then make sure the process is gone. The answer is
   * awaited so the server has finished its own work, and the bound starts first so a server that
   * never answers still ends. A language server does not stop when it is told to: tsc answers
   * `shutdown`, takes `exit`, and keeps serving, so the process is ended here rather than at the 2
   * s bound every close would otherwise pay.
   */
  async shutdown(): Promise<void> {
    if (this.closed === null) {
      const exited = this.untilExit();
      await Promise.race([this.send("shutdown", undefined).catch(() => undefined), exited]);
      this.notify("exit", undefined);
      this.child.kill("SIGTERM");
      await exited;
    }
    this.dispose();
  }

  private send<R>(method: string, params: unknown): Promise<R> {
    this.lastMethod = method;
    if (this.closed !== null) return Promise.reject(this.closed);
    return new Promise<R>((resolve, reject) => {
      const fail = (error: LspError) => reject(error);
      this.inflight.add(fail);
      this.connection.sendRequest<R>(method, params).then(
        (value) => {
          this.inflight.delete(fail);
          resolve(value);
        },
        (thrown: unknown) => {
          this.inflight.delete(fail);
          reject(requestError(method, thrown));
        },
      );
    });
  }

  /** A server that died leaves its pending answers unanswered; they fail with that fact. */
  private fail(error: LspError): void {
    if (this.closed !== null) return;
    this.closed = error;
    for (const reject of this.inflight) reject(error);
    this.inflight.clear();
  }

  private untilExit(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.child.kill("SIGKILL"), 2000);
      timer.unref();
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private dispose(): void {
    this.connection.dispose();
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGTERM");
  }

  /**
   * The requests a server may send, answered by what jint actually offers: no settings, no edit
   * application, no progress of its own. A request left unanswered blocks the server, so each known
   * one gets its honest answer; an unknown one is refused with MethodNotFound rather than answered
   * with a success jint did not earn. The spec reserves that code for `$`-prefixed requests and
   * requires it there.
   */
  private serveServerRequests(): void {
    this.connection.onRequest((method: string, params: unknown) => {
      switch (method) {
        case "workspace/configuration": {
          const items = (params as { items?: readonly unknown[] } | undefined)?.items ?? [];
          return items.map(() => null);
        }
        case "workspace/workspaceFolders":
          return this.root === undefined
            ? null
            : [{ uri: this.root, name: this.root.split("/").filter(Boolean).at(-1) ?? this.root }];
        case "client/registerCapability":
        case "client/unregisterCapability":
        case "window/workDoneProgress/create":
        case "window/showMessageRequest":
          return null;
        case "workspace/applyEdit":
          return { applied: false, failureReason: "jint does not apply edits" };
        default:
          throw new ResponseError(
            ErrorCodes.MethodNotFound,
            `jint does not answer the server request '${method}'`,
          );
      }
    });
  }
}
