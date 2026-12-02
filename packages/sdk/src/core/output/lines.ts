/**
 * The raw-line reporter — the CLI's default stdout. Findings only, one line per finding (the
 * canonical report's raw projection; classifications stay json-side). Stream discipline (clig):
 * stdout is pure finding data, stderr carries the run's own errors, degradation notes, and the
 * totals line. Every stderr string here is UNPREFIXED — the tool prefix is the client's voice,
 * added at its write site; note lines carry the SDK's `note: ` marker for the client's note
 * treatment. Line shape (LINE_SCHEMA):
 *
 * Path#id@L<line> rule level score [(cached)]
 *
 * Path#id is the finding input (the run-scoped key the app pairs with; it does NOT print). The raw
 * line is the LOC form only:
 *
 * Path@L<start> or Path@L<start>-L<end> (collapsed to the single line when start == end) rule level
 * score - the range form pastes back into the element-scoped CLI noun. A trailing (cached) says the
 * answer cache served the reading: nothing was asked for it in this run.
 *
 * The finding note stays json-side (author messages ride the finding.message continuation line when
 * present); the run id is named once per run in the stderr requests notice.
 */

import { headCell, row, SEVERITY_WIDTH, tailCell, PATH_WIDTH, RULE_WIDTH } from "./format.ts";
import type { LintReport } from "../lint.ts";

export interface LinesRender {
  /** Findings, one raw line each. Empty when nothing was flagged. */
  readonly stdout: string;
  /** Run errors, degradation notes, totals. Empty when the run was clean and unrecorded. */
  readonly stderr: string;
}

export function renderLines(report: LintReport): LinesRender {
  const out: string[] = [];
  for (const f of report.findings) {
    // The element id is run-scoped (the report input stays path#id for the app to pair with); the
    // public line carries the LOC anchor only.
    const stem = f.input.split("#")[0]!;
    // LOC anchor: bare @L<start> for a single-line element; @L<start>-L<end> (paste-backable
    // into the element-scoped noun) when the element spans lines.
    const anchor =
      f.location === undefined
        ? ""
        : f.location.span.start.line === f.location.span.end.line
          ? `@L${f.location.span.start.line}`
          : `@L${f.location.span.start.line}-L${f.location.span.end.line}`;
    out.push(
      row(
        tailCell(stem + anchor, PATH_WIDTH),
        headCell(f.rule, RULE_WIDTH),
        headCell(f.severity, SEVERITY_WIDTH),
        f.value.toFixed(2),
        ...(f.cached === true ? ["(cached)"] : []),
      ),
    );
    // A callback decision's message is an instruction to the caller (how to remediate — severity
    // says whether, message says how). Rendered as a continuation line beneath its finding line,
    // indented so it never parses as a finding row (LINE_SCHEMA).
    if (f.message !== undefined) out.push("    " + f.message);
  }

  const err: string[] = [];
  // Run errors — a ClassifyError is a subject the linter could not classify, not a lint finding.
  for (const e of report.errors)
    err.push(`error ${e.code}${e.input === "" ? "" : ` ${e.input}`}: ${e.message}`);
  // Degradation notes (oversized skips, scope exclusions): in-band, never silent. The note marker
  // is the SDK's voice for the client's note treatment (jint: note: ...).
  for (const note of report.notes) err.push(`note: ${note}`);
  // Refused readings are neither findings nor errors: one line counts them, per rule.
  const refusedByRule = new Map<string, number>();
  for (const m of report.classifications)
    if (m.refused) refusedByRule.set(m.rule, (refusedByRule.get(m.rule) ?? 0) + 1);
  if (refusedByRule.size > 0) {
    const total = [...refusedByRule.values()].reduce((sum, n) => sum + n, 0);
    const perRule = [...refusedByRule].sort(([a], [b]) => a.localeCompare(b));
    err.push(`refused: ${total} (${perRule.map(([rule, n]) => `${rule} ${n}`).join(", ")})`);
  }
  const errors = report.findings.filter((f) => f.severity === "error").length;
  // Zero findings on zero classifications is NOT a pass - qualify it so a scoped run that measured
  // nothing never reads as clean (the exit code already says 4; the line must agree).
  const nothingMeasured =
    report.classifications.length === 0 && report.errors.length === 0
      ? " - nothing was measured"
      : "";
  err.push(
    `${report.findings.length} ${report.findings.length === 1 ? "problem" : "problems"} (${errors} ${errors === 1 ? "error" : "errors"}, ${report.findings.length - errors} ${report.findings.length - errors === 1 ? "warning" : "warnings"})${nothingMeasured}`,
  );

  return {
    stdout: out.length > 0 ? out.join("\n") + "\n" : "",
    stderr: err.length > 0 ? err.join("\n") + "\n" : "",
  };
}
