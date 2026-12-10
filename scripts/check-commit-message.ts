/**
 * Check one commit message against this repo's commit format, and exit 1 on a finding.
 *
 * The parts come from the `git` grammar, so the subject, a body line, a trailer and git's own
 * template comments are told apart by the parse and not by a regex over the whole text. The shapes
 * below are exact, so they belong here rather than to a classifier.
 *
 * Usage: bun scripts/check-commit-message.ts <path to the message> The git `commit-msg` hook passes
 * `.git/COMMIT_EDITMSG`; the harness gate passes a temp file.
 */

import { readFileSync } from "node:fs";
import { decompose } from "../packages/sdk/src/core/grammars/walk.ts";

/** A subject git writes itself: git's own merge, a revert, an autosquash marker, a release tag. */
const GIT_WRITTEN: readonly RegExp[] = [
  /^Merge /,
  /^Revert "/,
  /^fixup! /,
  /^squash! /,
  /^v\d+\.\d+\.\d+$/,
];

/** `package(scope): description` - the package first, a scope in parentheses when it narrows it. */
const SUBJECT = /^[a-z][a-z0-9-]*(\([a-z][a-z0-9-]*\))?!?: \S/;

const SUBJECT_MAX = 72;
const BODY_LINE_MAX = 100;

interface Finding {
  readonly line: number;
  readonly said: string;
  readonly fix: string;
}

const path = process.argv[2];
if (path === undefined) {
  process.stderr.write("usage: bun scripts/check-commit-message.ts <message file>\n");
  process.exit(2);
}

function judgeSubject(subject: Part | undefined): Finding[] {
  if (subject === undefined) {
    return [
      {
        line: 1,
        said: "the message has no first line",
        fix: "write a subject on line 1: `package(scope): description`",
      },
    ];
  }
  if (GIT_WRITTEN.some((pattern) => pattern.test(subject.content))) return [];
  const text = subject.content.trim();
  const findings: Finding[] = [];
  if (!SUBJECT.test(text)) {
    findings.push({
      line: 1,
      said: `the subject does not read \`package(scope): description\`: ${JSON.stringify(text)}`,
      fix: "name the package, the scope in parentheses when it narrows, then a colon and the change",
    });
  }
  if (text.length > SUBJECT_MAX) {
    findings.push({
      line: 1,
      said: `the subject is ${text.length} characters`,
      fix: `keep the subject to ${SUBJECT_MAX} characters or fewer`,
    });
  }
  return findings;
}

function judgeLine(part: Part): Finding | undefined {
  if (part.nodeType === "message_line" && part.content.length > BODY_LINE_MAX) {
    return {
      line: part.span.start.line,
      said: `the body line is ${part.content.length} characters`,
      fix: `wrap the body at ${BODY_LINE_MAX} characters`,
    };
  }
  if (
    part.nodeType === "trailer" &&
    part.content.slice(part.content.indexOf(":") + 1).trim() === ""
  ) {
    return {
      line: part.span.start.line,
      said: "the trailer has no value",
      fix: "put the value after the colon, or delete the line",
    };
  }
  return undefined;
}

const message = readFileSync(path, "utf8");
const inventory = await decompose(message, "git");
const parts = [...inventory.definitions, ...inventory.comments, ...inventory.imports].sort(
  (a, b) => a.span.startByte - b.span.startByte,
);

const findings = [
  ...judgeSubject(parts.find((part) => part.nodeType === "subject")),
  ...parts.flatMap((part) => judgeLine(part) ?? []),
];

if (findings.length === 0) process.exit(0);

for (const finding of findings) {
  process.stderr.write(`${path}:${finding.line}: ${finding.said}\n    fix: ${finding.fix}\n`);
}
process.exit(1);
