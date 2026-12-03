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

import { rmSync } from "node:fs";
import { dirname } from "node:path";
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
import { findUi } from "./ui-registry.ts";

export interface RunOptions extends LintOptions {
  /** The config file that ran (absolute), for the manifest; null when no file was the config. */
  configPath?: string | null;
  /** The directory the invocation ran from, for the manifest; default process.cwd(). */
  cwd?: string;
  /** The invocation's argv, for the manifest; default process.argv. */
  argv?: readonly string[];
}

/** A custom rule holds code policy, so its handle stays out of the record. */
function handlesOf(options: RunOptions): Record<string, unknown> {
  return Object.fromEntries(
    options.config.rules.flatMap((rule) =>
      rule.handleData ? [[rule.name, rule.handleData] as const] : [],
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

/**
 * Lint, record and finish one run. Returns the transaction's handle (its id, paths and sink) and
 * the report whose exact bytes report.json holds.
 */
export async function run(options: RunOptions): Promise<{ run: Run; report: LintReport }> {
  const { configPath = null, cwd = process.cwd(), argv = process.argv, ...lintOptions } = options;
  const record = setupRun({ configPath, cwd, argv });
  let report: LintReport;
  try {
    report = await collectReport(lint({ ...lintOptions, sink: record.sink }));
    await attachRunPointer(report, record, report.run);
    const manifest: ManifestInput = { handles: handlesOf(options) };
    writeRun(record, { report: renderJson(report), manifest });
  } catch (thrown) {
    // No record exists yet: the staging directory holds a half-run, and nothing else refers to it.
    rmSync(record.staged, { recursive: true, force: true });
    throw thrown;
  }
  // Past this point the record IS the run: a failed rename throws, and the staged directory stays.
  finishRun(record);
  return { run: record, report };
}
