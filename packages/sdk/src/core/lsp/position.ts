/**
 * Jint's own coordinates (byte offsets, 1-based lines, byte columns from tree-sitter) and LSP's
 * coordinates (0-based lines, characters in an encoding the server and client agreed on) differ in
 * both basis and subject. One conversion lives here, used in both directions: a rule hands over a
 * span, a language server hands back ranges.
 *
 * The encoding is a run's negotiation, never a constant: a server that only counts UTF-16 code
 * subjects and a server that counts UTF-8 bytes see a different character for the same byte
 * offset.
 */

import type { Span } from "../types.ts";
import type { Position, Range } from "vscode-languageserver-protocol";

/** The two encodings jint offers; UTF-32 is not offered, so a server cannot pick it. */
export type PositionEncoding = "utf-8" | "utf-16";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const NEWLINE = 0x0a;

function lineStarts(bytes: Uint8Array): number[] {
  const starts = [0];
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === NEWLINE) starts.push(i + 1);
  return starts;
}

/** The byte just past the line's last character (its newline, when it has one). */
function lineEnd(bytes: Uint8Array, starts: readonly number[], line: number): number {
  const next = starts[line + 1];
  return next === undefined ? bytes.length : next - 1;
}

function lineStart(starts: readonly number[], line: number, where: string): number {
  const start = starts[line];
  if (start === undefined) {
    throw new Error(
      `${where}: line ${line + 1} is past the ${starts.length} line(s) of the source`,
    );
  }
  return start;
}

/**
 * Characters as the negotiated encoding counts them: UTF-16 code subjects, or UTF-8 bytes (LSP's
 * UTF-8 positions are byte offsets, not code-point offsets).
 */
function encodedLength(text: string, encoding: PositionEncoding): number {
  return encoding === "utf-16" ? text.length : encoder.encode(text).length;
}

/** How many bytes of `text` the first `characters` encoded characters span. */
function bytePrefix(text: string, characters: number, encoding: PositionEncoding): number {
  let subjects = 0;
  let bytes = 0;
  for (const character of text) {
    const width = encoder.encode(character).length;
    const subjectsOfChar = encoding === "utf-16" ? character.length : width;
    if (subjects + subjectsOfChar > characters) break;
    subjects += subjectsOfChar;
    bytes += width;
  }
  return bytes;
}

/** The LSP position a span starts at, under the encoding the server reported. */
export function toPosition(span: Span, source: string, encoding: PositionEncoding): Position {
  const bytes = encoder.encode(source);
  const starts = lineStarts(bytes);
  const line = span.start.line - 1;
  const start = lineStart(starts, line, "toPosition");
  const end = Math.min(start + span.start.column, lineEnd(bytes, starts, line));
  const prefix = decoder.decode(bytes.subarray(start, end));
  return { line, character: encodedLength(prefix, encoding) };
}

/** A server's range as jint's span: the same text, measured in bytes. */
export function toSpan(range: Range, source: string, encoding: PositionEncoding): Span {
  const bytes = encoder.encode(source);
  const starts = lineStarts(bytes);
  const point = (position: Position): { line: number; column: number; byte: number } => {
    const start = lineStart(starts, position.line, "toSpan");
    const end = lineEnd(bytes, starts, position.line);
    const text = decoder.decode(bytes.subarray(start, end));
    const column = bytePrefix(text, position.character, encoding);
    return { line: position.line + 1, column, byte: start + column };
  };
  const startPoint = point(range.start);
  const endPoint = point(range.end);
  return {
    start: { line: startPoint.line, column: startPoint.column },
    end: { line: endPoint.line, column: endPoint.column },
    startByte: startPoint.byte,
    endByte: endPoint.byte,
  };
}
