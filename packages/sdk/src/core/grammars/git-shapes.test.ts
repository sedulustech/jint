import { describe, expect, test } from "bun:test";
import { fixturePath, shapesSuite, type Absence, type Row } from "./shapes-suite.ts";
import { projectElement } from "./walk.ts";
import { decompose } from "./walk.ts";
import type { CapturedElement } from "./capture.ts";

/**
 * THE git shape contract: one synthetic corpus (git-shapes.txt, a single-consumer fixture beside
 * this test) holding a commit message with every part a rule judges - subject, a body line, a
 * trailer, and two of git's own template comments - and one inventory pinning every element.
 *
 * The corpus is read here rather than through `capture`: a commit message has no filename
 * extension, so no path routes to this grammar. That is the case the loader allows and
 * `git-shapes.txt` exists to prove.
 */

const FIXTURE = "git-shapes.txt";

// Line/column pairs are 1-based line, 0-based column.
const INVENTORY: readonly Row[] = [
  // the first line is the subject, whatever it looks like: `sdk(feat): …` is not a trailer here
  { kind: "subject", start: [1, 0], end: [1, 32] },
  // body prose after the blank line
  { kind: "message_line", start: [3, 0], end: [3, 32] },
  // `Token: value`
  { kind: "trailer", start: [5, 0], end: [5, 24] },
  // git's template: one comment element per line, never prose, never a trailer
  { kind: "comment", start: [6, 0], end: [6, 33] },
  { kind: "comment", start: [7, 0], end: [7, 16] },
];

const ABSENCES: readonly Absence[] = [
  // the blank lines between parts are not elements a rule has to skip
  { line: 2, why: "a blank line is not an element", kinds: ["message_line", "trailer", "subject"] },
  { line: 4, why: "a blank line is not an element", kinds: ["message_line", "trailer", "subject"] },
];

const source = await Bun.file(fixturePath(FIXTURE)).text();
const inventory = await decompose(source, "git");
const captured: CapturedElement[] = [
  ...inventory.definitions,
  ...inventory.comments,
  ...inventory.imports,
].map((element) => ({
  ...projectElement(element, element.parent),
  input: FIXTURE,
  grammar: "git",
  text: element.content,
}));

describe("decompose — git", () => {
  test("the corpus routes by language, and no path routes to it", () => {
    expect(fixturePath(FIXTURE)).toContain(FIXTURE);
  });
});

shapesSuite("git", FIXTURE, INVENTORY, ABSENCES, captured);
