/**
 * Decompose one recorded reading: derive the parts of the subject it judged, ask the rule's own
 * question once per part, and rank the parts by how much each carries the defect. The parts are
 * derived mechanically — indentation blocks for code, word windows for prose — so a rule needs
 * nothing authored for this and any rule can be asked where its reading lives.
 */

import { createClassifier } from "../core/provider/client.ts";
import { AddressError, readClassification, readOriginal } from "./api.ts";
import type { Classifier, QuestionSchema, ScoreRubric } from "../core/types.ts";
import type { ClassifyOptions } from "./classify.ts";

/** A candidate the ranking can point at: its line or character range, and the text asked about. */
export interface Candidate {
  readonly index: number;
  readonly span: { readonly start: number; readonly end: number };
  /** What the range measures: `line` for a block, `char` for a word window. */
  readonly subject: "line" | "char";
  readonly text: string;
  /** P(the part carries the defect), from the question's own level 1. */
  readonly carries: number;
}

export interface DecomposeOptions extends ClassifyOptions {
  /** How the run's files are found; the store's default when absent. */
  readonly readOptions?: Parameters<typeof readOriginal>[2];
}

export interface Decomposition {
  readonly runId: string;
  readonly classificationId: string;
  readonly rule: string;
  readonly input: string;
  /** The rule's question, the claim each part was asked about. */
  readonly claim: string;
  readonly candidates: readonly Candidate[];
}

/** The level answers every part is asked with: the part carries the defect, or it does not. */
const LEVELS: ScoreRubric = [
  "This part does not carry the defect the claim describes.",
  "This part carries the defect the claim describes.",
  "There is not enough information to tell whether this part carries it.",
  "The claim is not clear enough to tell.",
];

/**
 * Blocks at one indent level: a line at exactly `depth` opens a block, a deeper line joins it. Line
 * numbers stay absolute, so a block's span is where it sits in the subject.
 */
function blocksAt(lines: readonly string[], depth: number): Candidate[] {
  const indent = (line: string): number => line.match(/^ */)?.[0].length ?? 0;
  const out: Candidate[] = [];
  let start = -1;
  const close = (end: number): void => {
    if (start === -1) return;
    // blank lines between blocks belong to neither: a span ends on the block's last line
    const body = lines.slice(start, end);
    while (body.length > 0 && body[body.length - 1]!.trim() === "") body.pop();
    if (body.join("").trim() !== "")
      out.push({
        index: out.length,
        span: { start: start + 1, end: start + body.length },
        subject: "line",
        text: body.join("\n"),
        carries: 0,
      });
    start = -1;
  };
  lines.forEach((line, at) => {
    if (line.trim() === "") return;
    const level = indent(line);
    // a dedent ends the block: a shallower line is not part of what this depth opened
    if (level < depth) {
      close(at);
      return;
    }
    if (level === depth) {
      close(at);
      start = at;
    }
  });
  close(lines.length);
  return out;
}

/** Sliding word windows: six words, stride three, so a phrase that matters sits inside one. */
function windowsOf(text: string): Candidate[] {
  const words = [...text.matchAll(/\S+/g)].map((match) => ({
    start: match.index ?? 0,
    end: (match.index ?? 0) + match[0].length,
  }));
  const out: Candidate[] = [];
  for (let at = 0; at < words.length; at += 3) {
    const last = Math.min(at + 6, words.length);
    const start = words[at]!.start;
    const end = words[last - 1]!.end;
    out.push({
      index: out.length,
      span: { start, end },
      subject: "char",
      text: text.slice(start, end),
      carries: 0,
    });
    if (last === words.length) break;
  }
  return out;
}

/**
 * The subject's parts. Indentation gives blocks: the shallowest depth that yields three or more of
 * them is the subject's own structure — a function's braces are one block at depth 0, its
 * statements are three at depth 2. A subject with no indentation to read (prose) gives word windows
 * instead.
 */
export function candidatesOf(text: string): Candidate[] {
  const lines = text.split("\n");
  const indents = [
    ...new Set(
      lines.filter((line) => line.trim() !== "").map((line) => line.match(/^ */)?.[0].length ?? 0),
    ),
  ].sort((a, b) => a - b);
  const blocks = indents
    .map((depth) => blocksAt(lines, depth))
    .find((candidate) => candidate.length >= 3);
  return blocks ?? windowsOf(text);
}

/** The question one part is asked: the rule's claim, then the part itself, quoted inline. */
function questionFor(claim: string, part: Candidate): QuestionSchema {
  const text = part.text.replace(/\n/g, " ⏎ ");
  return {
    type: "score",
    instructions: `${claim} Is this part where it happens: <<${text}>>?`,
    criteria: LEVELS,
  };
}

/**
 * Decompose a recorded reading. One call asks every candidate, so the ranking costs one request;
 * the answer's level-1 probability is the part's score, and the highest score ranks first.
 */
export async function decompose(
  runId: string,
  classificationId: string,
  options: DecomposeOptions = {},
): Promise<Decomposition> {
  const reading = await readClassification(runId, classificationId, options.readOptions);
  if (reading === null) throw new AddressError(`no such classification: ${classificationId}`, 404);
  const original = await readOriginal(
    runId,
    { rule: reading.rule, input: reading.input },
    options.readOptions,
  );
  const request = original.request.request;
  const state = request?.state as { path?: string; content?: string; source?: string } | undefined;
  const recorded = request?.questions;
  const claim = recorded === undefined ? undefined : Object.values(recorded)[0]?.instructions;
  if (state === undefined || claim === undefined)
    throw new Error(`the run holds no recorded question for ${reading.rule} at ${reading.input}`);
  const text = state.content ?? state.source ?? "";
  const candidates = candidatesOf(text);
  if (candidates.length === 0) throw new Error(`nothing to split in ${reading.input}`);
  const classifier: Classifier =
    options.classifier ?? createClassifier({ sink: null, log: () => {} });
  const questions = Object.fromEntries(
    candidates.map((part) => [`p${part.index}`, questionFor(claim, part)]),
  );
  const askedState = {
    path: state.path ?? "",
    content: text,
    id: state.path ?? "",
  };
  const answers = (await classifier(askedState, questions)) as Record<
    string,
    { value?: number; probabilities?: Record<string, number> }
  >;
  const scored = candidates.map((part) => ({
    ...part,
    carries: answers[`p${part.index}`]?.probabilities?.["1"] ?? 0,
  }));
  return {
    runId,
    classificationId,
    rule: reading.rule,
    input: reading.input,
    claim,
    candidates: [...scored].sort((a, b) => b.carries - a.carries),
  };
}
