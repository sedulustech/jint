/**
 * A rule's view of what stands around its subject: the units that call it, the units it calls, and
 * the places that name it. A name index answered these badly (reference precision 0.006), so a
 * language server answers them; the rule gets edges it can put into its state.
 *
 * One server per (language, project root), started on the first call - a rule that never asks never
 * pays for one. Edges are self-contained (both endpoints, both spans): a rule reads one edge
 * without any node table to join against.
 */

import { readFileSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  SymbolKind,
  type CallHierarchyIncomingCall,
  type CallHierarchyItem,
  type CallHierarchyOutgoingCall,
  type DocumentSymbol,
  type Location,
  type Position,
  type Range,
  type ServerCapabilities,
  type SymbolInformation,
} from "vscode-languageserver-protocol";
import { EMBEDDED, languageOf } from "../grammars/walk.ts";
import { SetupError, type Span } from "../types.ts";
import { LspClient, LspError, type ServerInfo } from "./client.ts";
import { captureOf, unmappedKindsNote } from "./kinds.ts";
import { toPosition, toSpan, type PositionEncoding } from "./position.ts";
import { serverFor, type ServerSpec } from "./servers.ts";
import type { SharedCapture } from "../grammars/shared.ts";

const PREPARE = "textDocument/prepareCallHierarchy";
const INCOMING = "callHierarchy/incomingCalls";
const OUTGOING = "callHierarchy/outgoingCalls";
const REFERENCES = "textDocument/references";
const SYMBOLS = "textDocument/documentSymbol";
/** A note names a bounded number of places; the count carries the rest. */
const MAX_NAMED_PLACES = 5;

/** One end of a relation: a unit a server named, at a place in its file. */
export interface Endpoint {
  readonly path: string;
  readonly name: string;
  /** The server's own value, verbatim; jint never rewrites it. */
  readonly symbolKind: SymbolKind;
  /** Present only when kinds.ts maps the server's kind to a shared capture. */
  readonly capture?: SharedCapture;
  readonly span: Span;
}

export type RelationKind = "callers" | "callees" | "references";

/**
 * The subject a rule hands in. The rule's element carries the file it sits in; the contract's
 * report element (Element) does not, so the path is part of this seam. `name` is optional because
 * an unnamed element still has edges the server can resolve from its span.
 */
export interface RelationSubject {
  readonly path: string;
  readonly name?: string;
  readonly span: Span;
}

/** One resolved relation. `from` calls/names `to` for callers and references; `to` for callees. */
export interface RelationEdge {
  readonly relation: RelationKind;
  readonly from: Endpoint;
  readonly to: Endpoint;
}

/**
 * The answer, and whether it is an answer at all. `no-symbol` says the server named nothing at the
 * subject's place - a comment, a file, a position inside an expression - so an empty edge list
 * means "nothing asked", never "no callers". A rule reads `status` before it reads `edges`.
 */
export type RelationsState =
  | {
      readonly status: "complete";
      readonly subject: Endpoint;
      readonly edges: readonly RelationEdge[];
      /** Rendered from the edges by defaultText(); a rule reads edges, never this. */
      readonly text: string;
    }
  | {
      readonly status: "no-symbol";
      readonly subject: RelationSubject;
      readonly edges: readonly [];
      readonly text: "";
    };

/** What a rule calls: the three questions, and the run-level facts the engine records. */
export interface Relations {
  callers(subject: RelationSubject): Promise<RelationsState>;
  callees(subject: RelationSubject): Promise<RelationsState>;
  references(subject: RelationSubject): Promise<RelationsState>;
  /** One record per server this run started, with what it said it is. */
  servers(): readonly RelationsServer[];
  /** The run's degradation notes so far, one aggregated note per gap. */
  notes(): readonly string[];
  close(): Promise<void>;
}

/** A server a run started: which language, which root, and what it reported about itself. */
export interface RelationsServer {
  readonly language: string;
  readonly root: string;
  readonly encoding: PositionEncoding;
  readonly serverInfo?: ServerInfo;
}

export interface RelationsOptions {
  /** The project root a server reasons over: the config's directory. */
  readonly root: string;
  /**
   * The directory a subject's path is written against: the run's input, which the walk reports
   * paths relative to. Absent = the root, for a caller that uses absolute paths.
   */
  readonly base?: string;
  /** A whole server spec instead of the language's default: a test names a fixture this way. */
  readonly server?: ServerSpec;
}

interface Origin {
  readonly client: LspClient;
  readonly uri: string;
  readonly position: Position;
  readonly item: CallHierarchyItem;
  readonly subject: Endpoint;
}

interface FlatSymbol {
  readonly name: string;
  readonly kind: SymbolKind;
  readonly range: Range;
}

/** Where the subject's own text first holds its name, in bytes, when that is inside its span. */
function nameByte(source: string, subject: RelationSubject): number | undefined {
  if (subject.name === undefined) return undefined;
  const bytes = Buffer.from(source, "utf8");
  const at = bytes.indexOf(Buffer.from(subject.name, "utf8"), subject.span.startByte);
  return at === -1 || at >= subject.span.endByte ? undefined : at;
}

/** A degenerate span at one byte offset, for a position the server can resolve. */
function spanAtByte(source: string, byte: number): Span {
  const bytes = Buffer.from(source, "utf8");
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < byte; i++) {
    if (bytes[i] === 0x0a) {
      line += 1;
      lineStart = i + 1;
    }
  }
  const column = byte - lineStart;
  return { start: { line, column }, end: { line, column }, startByte: byte, endByte: byte };
}

/** A path as the run's text writes it: relative to the project root. */
function displayPath(root: string, path: string): string {
  const shown = relative(root, path);
  // A file outside the base keeps its absolute form: a relative path that climbs out names no file
  // a reader can resolve, and a library declaration is a real answer.
  if (shown.startsWith("..")) return path;
  return shown === "" ? basename(path) : shown;
}

class RelationSession implements Relations {
  private readonly clients = new Map<string, Promise<LspClient>>();
  /** Every client this session opened, including one still waiting for its handshake. */
  private readonly connected = new Set<LspClient>();
  private readonly texts = new Map<string, string>();
  private readonly symbols = new Map<string, Promise<readonly FlatSymbol[]>>();
  private readonly unmappedKinds = new Set<SymbolKind>();
  private readonly nameless = new Set<string>();
  private readonly records: RelationsServer[] = [];

  constructor(private readonly options: RelationsOptions) {}

  /**
   * The directory a subject's path and every edge path are relative to: the run's input base when
   * it names one, else the root. It is the same directory the walk wrote element paths against, so
   * a relation's `path` equals the element's `path`.
   */
  private get pathBase(): string {
    return this.options.base ?? this.options.root;
  }

  async callers(subject: RelationSubject): Promise<RelationsState> {
    const origin = await this.originOf(subject);
    if (origin === null) return { status: "no-symbol", subject, edges: [], text: "" };
    const calls = await this.request<readonly CallHierarchyIncomingCall[] | null>(
      origin.client,
      "callHierarchyProvider",
      INCOMING,
      { item: origin.item },
    );
    const edges: RelationEdge[] = [];
    for (const call of calls ?? []) {
      const from = await this.endpointOf(
        origin.client,
        call.from,
        call.fromRanges[0] ?? call.from.range,
      );
      edges.push({ relation: "callers", from, to: origin.subject });
    }
    return stateOf("callers", origin.subject, edges);
  }

  async callees(subject: RelationSubject): Promise<RelationsState> {
    const origin = await this.originOf(subject);
    if (origin === null) return { status: "no-symbol", subject, edges: [], text: "" };
    const calls = await this.request<readonly CallHierarchyOutgoingCall[] | null>(
      origin.client,
      "callHierarchyProvider",
      OUTGOING,
      { item: origin.item },
    );
    const edges: RelationEdge[] = [];
    for (const call of calls ?? []) {
      const to = await this.endpointOf(origin.client, call.to, call.to.range);
      edges.push({ relation: "callees", from: origin.subject, to });
    }
    return stateOf("callees", origin.subject, edges);
  }

  async references(subject: RelationSubject): Promise<RelationsState> {
    const origin = await this.originOf(subject);
    if (origin === null) return { status: "no-symbol", subject, edges: [], text: "" };
    const places = await this.request<readonly Location[] | null>(
      origin.client,
      "referencesProvider",
      REFERENCES,
      {
        textDocument: { uri: origin.uri },
        position: origin.position,
        context: { includeDeclaration: false },
      },
    );
    const edges: RelationEdge[] = [];
    for (const place of places ?? []) {
      const from = await this.referencingEndpoint(origin.client, place);
      edges.push({ relation: "references", from, to: origin.subject });
    }
    return stateOf("references", origin.subject, edges);
  }

  servers(): readonly RelationsServer[] {
    return this.records;
  }

  notes(): readonly string[] {
    const notes: string[] = [];
    const kinds = unmappedKindsNote(this.unmappedKinds);
    if (kinds !== null) notes.push(kinds);
    if (this.nameless.size > 0) {
      const places = [...this.nameless].sort().slice(0, MAX_NAMED_PLACES).join(", ");
      const more =
        this.nameless.size > MAX_NAMED_PLACES
          ? `, and ${this.nameless.size - MAX_NAMED_PLACES} more`
          : "";
      notes.push(
        `${this.nameless.size} element(s) got no relation answer: the language server named no symbol at ${places}${more}`,
      );
    }
    return notes;
  }

  async close(): Promise<void> {
    // A client whose handshake never answered is still a client this session opened, and it is
    // closed here: awaiting `clients` would wait for an answer that never comes.
    const clients = [...this.connected];
    this.connected.clear();
    this.clients.clear();
    await Promise.all(
      clients.map((client) =>
        client.shutdown().catch(() => {
          // a server that already left has nothing to shut down
        }),
      ),
    );
  }

  /** The subject's symbol as the server names it, plus the coordinates every request needs. */
  private async originOf(subject: RelationSubject): Promise<Origin | null> {
    const language = languageOf(EMBEDDED, subject.path);
    if (language === null) {
      throw new SetupError(
        "CONFIG_INVALID",
        `no language server can resolve ${subject.path}: the path names no language jint knows`,
      );
    }
    const client = await this.clientFor(language);
    const path = resolve(this.pathBase, subject.path);
    const uri = pathToFileURL(path).href;
    const text = this.textOf(path);
    const named = nameByte(text, subject);
    // A span starts at the declaration keyword ("export function ..."), which no call hierarchy
    // names; the declared name does. The span's own start stays the fallback for a nameless element.
    const anchor = named === undefined ? subject.span : spanAtByte(text, named);
    const item = await this.prepareAt(client, uri, subject, [anchor, subject.span]);
    if (item === null) {
      const shown = displayPath(this.pathBase, path);
      this.nameless.add(`${shown}:${subject.span.start.line}`);
      return null;
    }
    const position = toPosition(anchor, text, client.encoding);
    const endpoint: Endpoint = {
      path: displayPath(this.pathBase, path),
      name: item.name,
      symbolKind: item.kind,
      capture: this.captureOf(item.kind),
      span: subject.span,
    };
    return { client, uri, position, item, subject: endpoint };
  }

  /** The first anchor the server resolves to a symbol; a keyword start may resolve to none. */
  private async prepareAt(
    client: LspClient,
    uri: string,
    subject: RelationSubject,
    anchors: readonly Span[],
  ): Promise<CallHierarchyItem | null> {
    for (const anchor of anchors) {
      const position = toPosition(
        anchor,
        this.textOf(resolve(this.pathBase, subject.path)),
        client.encoding,
      );
      const items = await this.request<readonly CallHierarchyItem[] | null>(
        client,
        "callHierarchyProvider",
        PREPARE,
        { textDocument: { uri }, position },
      );
      const item = items?.[0];
      if (item !== undefined) return item;
    }
    return null;
  }

  private async clientFor(language: string): Promise<LspClient> {
    const key = `${language}\u0000${this.options.root}`;
    const existing = this.clients.get(key);
    if (existing !== undefined) return existing;
    const started = this.start(language, key);
    this.clients.set(key, started);
    return started;
  }

  private async start(language: string, key: string): Promise<LspClient> {
    const override = this.options.server === undefined ? {} : { server: this.options.server };
    const spec: ServerSpec = serverFor(language, override);
    const client = LspClient.connect(spec);
    this.connected.add(client);
    try {
      await client.initialize(pathToFileURL(this.options.root).href);
    } catch (thrown) {
      this.connected.delete(client);
      await client.shutdown();
      this.clients.delete(key);
      throw thrown;
    }
    const { serverInfo } = client;
    this.records.push(
      serverInfo === undefined
        ? { language, root: this.options.root, encoding: client.encoding }
        : { language, root: this.options.root, encoding: client.encoding, serverInfo },
    );
    return client;
  }

  /** A capability is the server's promise to answer; its absence names the method, not a blank. */
  private require(client: LspClient, capability: keyof ServerCapabilities, method: string): void {
    const provider = client.capabilities[capability];
    if (provider === undefined || provider === null || provider === false) {
      throw new LspError(
        `the language server does not implement "${method}" (it reports no ${capability} capability)`,
        { method },
      );
    }
  }

  private async request<T>(
    client: LspClient,
    capability: keyof ServerCapabilities,
    method: string,
    params: unknown,
  ): Promise<T> {
    this.require(client, capability, method);
    return client.request<T>(method, params);
  }

  private captureOf(kind: SymbolKind): SharedCapture | undefined {
    const capture = captureOf(kind);
    if (capture === undefined) this.unmappedKinds.add(kind);
    return capture;
  }

  private textOf(path: string): string {
    const cached = this.texts.get(path);
    if (cached !== undefined) return cached;
    const text = readFileSync(path, "utf8");
    this.texts.set(path, text);
    return text;
  }

  private async endpointOf(
    client: LspClient,
    item: CallHierarchyItem,
    range: Range,
  ): Promise<Endpoint> {
    const path = fileURLToPath(item.uri);
    const span = toSpan(range, this.textOf(path), client.encoding);
    return {
      path: displayPath(this.pathBase, path),
      name: item.name,
      symbolKind: item.kind,
      capture: this.captureOf(item.kind),
      span,
    };
  }

  /** A reference names its subject from inside a unit; that unit is the edge's `from`. */
  private async referencingEndpoint(client: LspClient, place: Location): Promise<Endpoint> {
    const path = fileURLToPath(place.uri);
    const span = toSpan(place.range, this.textOf(path), client.encoding);
    const enclosing = await this.enclosingSymbol(client, place.uri, place.range);
    const kind = enclosing?.kind ?? SymbolKind.File;
    return {
      path: displayPath(this.pathBase, path),
      name: enclosing?.name ?? basename(path),
      symbolKind: kind,
      capture: this.captureOf(kind),
      span,
    };
  }

  /** The smallest symbol on the file that holds the place; a declaration nests inside its file. */
  private async enclosingSymbol(
    client: LspClient,
    uri: string,
    range: Range,
  ): Promise<FlatSymbol | undefined> {
    const symbols = await this.symbolsOf(client, uri);
    const holders = symbols.filter((symbol) => contains(symbol.range, range.start));
    return holders.reduce<FlatSymbol | undefined>(
      (smallest, symbol) =>
        smallest === undefined || inner(symbol.range, smallest.range) ? symbol : smallest,
      undefined,
    );
  }

  private async symbolsOf(client: LspClient, uri: string): Promise<readonly FlatSymbol[]> {
    const cached = this.symbols.get(uri);
    if (cached !== undefined) return cached;
    // A label is decoration: a server that reports no symbols still answers references.
    const provider = client.capabilities.documentSymbolProvider;
    if (provider === undefined || provider === null || provider === false) return [];
    const pending = client
      .request<readonly (DocumentSymbol | SymbolInformation)[] | null>(SYMBOLS, {
        textDocument: { uri },
      })
      .then((answer) => flattenSymbols(answer ?? []));
    this.symbols.set(uri, pending);
    return pending;
  }
}

function inner(outer: Range, candidate: Range): boolean {
  return (
    contains(outer, candidate.start) &&
    contains(outer, candidate.end) &&
    !sameRange(outer, candidate)
  );
}

function sameRange(a: Range, b: Range): boolean {
  return (
    a.start.line === b.start.line &&
    a.start.character === b.start.character &&
    a.end.line === b.end.line &&
    a.end.character === b.end.character
  );
}

function contains(range: Range, position: Position): boolean {
  const afterStart =
    position.line > range.start.line ||
    (position.line === range.start.line && position.character >= range.start.character);
  const beforeEnd =
    position.line < range.end.line ||
    (position.line === range.end.line && position.character <= range.end.character);
  return afterStart && beforeEnd;
}

function flattenSymbols(symbols: readonly (DocumentSymbol | SymbolInformation)[]): FlatSymbol[] {
  const flat: FlatSymbol[] = [];
  const add = (symbol: DocumentSymbol): void => {
    flat.push({ name: symbol.name, kind: symbol.kind, range: symbol.range });
    for (const child of symbol.children ?? []) add(child);
  };
  for (const symbol of symbols) {
    if ("range" in symbol) add(symbol);
    else flat.push({ name: symbol.name, kind: symbol.kind, range: symbol.location.range });
  }
  return flat;
}

/** The edge's non-subject end: the caller for callers, the callee for callees, the namer here. */
function otherEnd(edge: RelationEdge): Endpoint {
  return edge.relation === "callees" ? edge.to : edge.from;
}

function dedupe(edges: readonly RelationEdge[]): RelationEdge[] {
  const seen = new Set<string>();
  return edges.filter((edge) => {
    const end = otherEnd(edge);
    const key = `${edge.relation}\u0000${end.path}\u0000${String(end.span.startByte)}\u0000${end.name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function stateOf(
  relation: RelationKind,
  subject: Endpoint,
  edges: readonly RelationEdge[],
): RelationsState {
  const unique = dedupe(edges);
  return {
    status: "complete",
    subject,
    edges: unique,
    text: defaultText(relation, subject, unique),
  };
}

export function defaultText(
  relation: RelationKind,
  subject: Endpoint,
  edges: readonly RelationEdge[],
): string {
  const header = `${relation.toUpperCase()} of ${subject.name} (${subject.path}:${subject.span.start.line})`;
  const ends = [...edges]
    .map(otherEnd)
    .sort(
      (a, b) =>
        a.path.localeCompare(b.path) ||
        a.span.start.line - b.span.start.line ||
        a.name.localeCompare(b.name),
    );
  const entries = ends.map((end) => ({ end, place: `${end.path}:${end.span.start.line}` }));
  const width = entries.reduce((widest, entry) => Math.max(widest, entry.place.length), 0);
  const rows = entries.map(({ end, place }) => `  ${place.padEnd(width)}   ${end.name}`);
  return [header, ...rows].join("\n");
}

/** A relations session; servers start on the first call and die with close(). */
/**
 * The session a run that made none hands to a rule: every question raises and names itself. A rule
 * that asks for relations fails the run with a sentence, and no server is born that nobody closes.
 */
export function absentRelations(): Relations {
  const refuse = (method: RelationKind): never => {
    throw new SetupError(
      "RULE_INVALID",
      `a rule asked the language server for ${method}, but this run made no relations session - jint makes one for each run it starts`,
    );
  };
  return {
    callers: async () => refuse("callers"),
    callees: async () => refuse("callees"),
    references: async () => refuse("references"),
    servers: () => [],
    notes: () => [],
    close: async () => undefined,
  };
}

export function createRelations(options: RelationsOptions): Relations {
  return new RelationSession(options);
}
