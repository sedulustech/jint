/**
 * One run, end to end: the transaction that owns the run record. run() claims a staging directory,
 * streams lint() into the run's sink, collects the report, writes the report and manifest inside
 * the staging directory, and only then finishes it under the run's id. A caller that wants no files
 * never enters this module - lint() takes a null sink and writes nothing.
 *
 * A throw before the record exists (from the lint, the report collection or the write) removes the
 * staging directory and rethrows: a run that cannot be finished leaves no half-run behind. A throw
 * from finishRun (the rename failed) keeps the staging directory - it holds the record, the error
 * names it, and the caller can still read the run it could not file. A process killed mid-run
 * cannot clean up at all: it leaves `<id>.partial`, which no listing reads.
 *
 * The record is never optional here: a completed run() always leaves both report.json and
 * manifest.json, so every directory the store lists has the report its page renders.
 */

import { existsSync, rmSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { collectReport, lint, type LintOptions, type LintReport, type RunPointer } from "./lint.ts";
import { renderJson } from "./output/json.ts";
import {
  finishRun,
  runStats,
  setupRun,
  writeRun,
  type ManifestInput,
  type Run,
} from "./provider/debug.ts";
import { createRelations } from "./relations/relations.ts";
import { findUi } from "./ui-registry.ts";

export interface RunOptions extends LintOptions {
  /** The config file that ran (absolute), for the manifest; null when no file was the config. */
  configPath?: string | null;
  /** The directory the invocation ran from, for the manifest; default process.cwd(). */
  cwd?: string;
  /** The invocation's argv, for the manifest; default process.argv. */
  argv?: readonly string[];
}

/**
 * The directory every element path is relative to - so the one a relation resolves a subject
 * against, and the one a path is displayed against. Two cases, and the walk already decides them: a
 * scoped walk prefixes paths with the input relative to the config's directory, and an unscoped
 * walk writes them relative to the input itself (the input's parent, for a file).
 */
export interface PathBaseOptions {
  /** The named input, when the invocation named one; else the config's own input. */
  readonly input?: string | readonly string[];
  readonly config: { readonly input?: unknown };
  readonly scopeBase?: string;
  readonly configPath?: string | null;
}

export function pathBase(options: PathBaseOptions, cwd: string): string {
  const input = options.input ?? options.config.input;
  if (typeof input !== "string") return cwd;
  const absolute = resolve(cwd, input);
  if (!existsSync(absolute)) return cwd;
  // A file operand is written as the caller wrote it, so the invocation's directory bases it. A
  // directory walk writes what the scope prefix says: the input under the config's directory.
  if (!statSync(absolute).isDirectory()) return cwd;
  if (options.scopeBase !== undefined && options.configPath != null) {
    return dirname(resolve(cwd, options.configPath));
  }
  return absolute;
}

/** A composed rule's handle belongs to one subject, so only declared tiers enter the record. */
function handlesOf(options: RunOptions): Record<string, unknown> {
  return Object.fromEntries(
    options.config.rules.flatMap((rule) =>
      rule.schema?.handle ? [[rule.name, rule.schema.handle] as const] : [],
    ),
  );
}

/**
 * The report's run pointer: the finished record's identity, what it used, and the run's page when a
 * UI server holds the store. The input accounting collectReport attached rides along.
 */
async function attachRunPointer(
  report: LintReport,
  record: Run,
  priorInput: RunPointer | undefined,
): Promise<void> {
  const stats = runStats(record);
  const ui = await findUi(dirname(record.final));
  report.run = {
    id: record.id,
    dir: record.final,
    model: stats.model,
    durationMs: stats.durationMs,
    usage: stats.usage,
    url: ui === null ? undefined : new URL(`runs/${record.id}`, ui).href,
  };
  if (priorInput?.input !== undefined) report.run.input = priorInput.input;
}

const INTERRUPTS = ["SIGINT", "SIGTERM"] as const;

/** What the guard needs from the process: listen, leave, and re-raise. */
export interface SignalHost {
  readonly pid: number;
  once(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
  kill(pid: number, signal: string): boolean;
}

/**
 * Remove the in-flight run's staging directory when the process is interrupted, then let the
 * default action end it. Returns the function that forgets the listeners.
 */
export function guardInterrupt(run: Run, host: SignalHost = process): () => void {
  const listeners = INTERRUPTS.map((signal) => {
    const onSignal = () => {
      forget();
      try {
        rmSync(run.staged, { recursive: true, force: true });
      } finally {
        host.kill(host.pid, signal);
      }
    };
    host.once(signal, onSignal);
    return [signal, onSignal] as const;
  });
  function forget(): void {
    for (const [signal, onSignal] of listeners) host.off(signal, onSignal);
  }
  return forget;
}

/**
 * Lint, record and finish one run. Returns the transaction's handle (its id, paths and sink) and
 * the report whose exact bytes report.json holds.
 */
export async function run(options: RunOptions): Promise<{ run: Run; report: LintReport }> {
  const { configPath = null, cwd = process.cwd(), argv = process.argv, ...lintOptions } = options;
  const record = setupRun({ configPath, cwd, argv });
  const forgetInterrupts = guardInterrupt(record);
  // One session for the run: its servers are what the record tells the next reader were consulted.
  const relations =
    options.relations ??
    createRelations({
      root: dirname(configPath ?? cwd),
      base: pathBase(options, cwd),
    });
  let report: LintReport;
  try {
    report = await collectReport(lint({ ...lintOptions, sink: record.sink, relations }));
    await attachRunPointer(report, record, report.run);
    const servers = relations.servers();
    const manifest: ManifestInput =
      servers.length === 0
        ? { handles: handlesOf(options) }
        : { handles: handlesOf(options), relations: { servers } };
    writeRun(record, { report: renderJson(report), manifest });
  } catch (thrown) {
    // No record exists yet: the staging directory holds a half-run, and nothing else refers to it.
    rmSync(record.staged, { recursive: true, force: true });
    throw thrown;
  } finally {
    await relations.close();
    forgetInterrupts();
  }
  // Past this point the record IS the run: a failed rename throws, and the staged directory stays.
  finishRun(record);
  return { run: record, report };
}
