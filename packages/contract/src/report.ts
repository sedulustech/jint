/**
 * The jint machine report payload shapes, as plain interfaces for consumers (the engine's TypeBox
 * schemas remain the validation truth; a type-level identity check in the engine pins the two
 * together, so this file cannot drift from the report schema).
 */

import type { HandlerData, Severity } from "./handlers.ts";

export interface Span {
  readonly start: { readonly line: number; readonly column: number };
  readonly end: { readonly line: number; readonly column: number };
  readonly startByte: number;
  readonly endByte: number;
}

export interface DocstringOwner {
  readonly kind: string;
  readonly name: string;
}

/**
 * THE element-kind vocabulary, runtime face: one entry per Element union member, in union order.
 * The union below stays the compile-time face; the two pins (compile-time at the union, runtime in
 * the sdk) make adding a kind without touching both a loud failure, not drift.
 */
export const elementKinds = [
  "file",
  "function",
  "method",
  "class",
  "type",
  "binding",
  "comment",
  "import",
] as const;
export type ElementKind = (typeof elementKinds)[number];
type _KindsMatch = [ElementKind] extends [Element["kind"]] ? true : never;
const _kindsPin: _KindsMatch = true;
/** Shared projection shape of every element: where it is, its label, its parent. */
interface ElementBase {
  /**
   * The element's name when its grammar binds one (@name): a definition's identifier, a section's
   * heading text. Absent for unnamed shapes (a paragraph, an import run).
   */
  readonly name?: string;
  readonly span: Span;
  /** Stable positional walk label ("d0", "c0", "i0"); render-only, never a join key. */
  readonly label: string;
  /** The enclosing element's walk label, when this element sits inside one. */
  readonly parent?: string;
}

/** A whole unit judged as one — a unit AND an element (glossary). */
export interface FileElement extends ElementBase {
  readonly kind: "file";
}

export interface FunctionElement extends ElementBase {
  readonly kind: "function";
  /** The declared name, when the walker could extract one. */
  readonly name?: string;
}

export interface TypeElement extends ElementBase {
  readonly kind: "type";
  readonly name?: string;
}

export interface ClassElement extends ElementBase {
  readonly kind: "class";
  readonly name?: string;
}

export interface MethodElement extends ElementBase {
  readonly kind: "method";
  readonly name?: string;
}

export interface BindingElement extends ElementBase {
  readonly kind: "binding";
  readonly name?: string;
}

export interface ImportElement extends ElementBase {
  readonly kind: "import";
}

export interface GrammarElement extends ElementBase {
  readonly kind: string & {};
  readonly name?: string;
}

export interface CommentElement extends ElementBase {
  readonly kind: "comment";
  /** For a docstring element: the module/class/function it documents. */
  readonly docstringOf?: DocstringOwner;
}

/**
 * The typed subject of a classification (tmp/designs/element.md): a closed discriminated union —
 * the projection of the walked element (kind, span, label, parent, kind-specific name), never its
 * full content. A whole-unit judgment carries FileElement.
 */
export type Element =
  | FileElement
  | FunctionElement
  | ClassElement
  | MethodElement
  | TypeElement
  | BindingElement
  | ImportElement
  | CommentElement
  | GrammarElement;

export interface ClassifiedAnswer {
  readonly value: number;
  readonly probabilities?: Record<string, number>;
  readonly confidence?: number;
  readonly choice?: string;
  readonly cached?: true;
}

/** The classification fields every classification carries, valued or refused. */
interface ClassificationBase {
  /** The classification's id: minted at creation, carried unchanged through every payload. */
  readonly id: string;
  readonly rule: string;
  readonly input: string;
  /** The answer cache served this reading: nothing was asked for it in this run. */
  readonly cached?: true;
  /**
   * The measured subject: what was classified, fully typed. Absent only from the bare classifyUnit
   * generator, which sees no source and so cannot span a FileElement — every report path (lint,
   * one-shot classify) attaches it.
   */
  readonly element?: Element;
}

export interface ValuedClassification extends ClassificationBase {
  readonly value: number;
  /**
   * The distribution the value summarizes: per level for score rules, per option label for choice
   * rules. Noul has no separate distribution — its probability IS the value.
   */
  readonly probabilities?: Record<string, number>;
  /**
   * The provider's own number, 0-1, on a score or choice answer. Never derived from the
   * probabilities and never read by a handler; absent when the provider sent none.
   */
  readonly confidence?: number;
  /**
   * The selected option's label, choice rules only. The value is that option's probability and
   * probabilities are keyed by option label.
   */
  readonly choice?: string;
  readonly refused?: undefined;
}

/**
 * A refused classification: the model was asked and gave no answer, so the question did not apply
 * to the element. It has no value, so no handle reads it and no finding follows.
 */
export interface RefusedClassification extends ClassificationBase {
  readonly refused: true;
}

/** One classification of a rule at one element; narrow on `refused` before reading `value`. */
export type Classification = ValuedClassification | RefusedClassification;

/** What a classifier returns for a question the model refused. */
export interface Refusal {
  readonly refused: true;
  /** The answer cache served this reading: nothing was asked for it in this run. */
  readonly cached?: true;
}

/**
 * A classification that crossed its handle's threshold: the actionable output. The note is the rule
 * author's message attached at the fired handle tier (any handle form); absent = a bare finding -
 * classifier-adjacent rubric prose never reaches findings.
 */
export interface Finding {
  readonly rule: string;
  readonly input: string;
  readonly value: number;
  readonly severity: Severity;
  /** The full distribution the value summarizes (one probability per criterion option). */
  readonly probabilities?: Record<string, number>;
  /**
   * The provider's own number, 0-1, on a score or choice answer. Never derived from the
   * probabilities and never read by a handler; absent when the provider sent none.
   */
  readonly confidence?: number;
  /** The selected option's label, choice rules only; value is that option's probability. */
  readonly choice?: string;
  /** The answer cache served this reading: nothing was asked for it in this run. */
  readonly cached?: true;
  /** The classification was too close to call and the rule's undecided tier fired. */
  readonly undecided?: true;
  /**
   * The custom-tier callback's remediation instruction to the caller fixing the finding: severity
   * says whether, message says how. Absent for noul and score (threshold-derived) findings.
   */
  readonly message?: string;
  /**
   * Exact element location for element-scoped findings: the element's input plus its byte/line span
   * into the source. Absent for files-target findings (relational, file-shaped).
   */
  readonly location?: { readonly input: string; readonly span: Span };
  /**
   * The rule author's message attached at the fired handle tier. Absent by default - default rules
   * carry no messages (authoring them is a deliberate, calibration-gated pass).
   */
  readonly note?: string;
}

/**
 * The run's self-description of one rule that ran: its name, its instructions, its criteria text,
 * and the compiled handle tiers (thresholds / score map, including any author message). handle is
 * null for a custom-tier callback rule (a code policy has no declarative tier form).
 */
export interface RuleDigest {
  readonly name: string;
  readonly instructions?: string;
  /**
   * Null for a custom-tier callback rule: its policy is code, not text - the criteria live in the
   * config source, which is the provenance for these rules.
   */
  readonly criteria:
    | readonly string[]
    | { readonly true: string; readonly false: string }
    | Readonly<Record<string, string>>
    | null;
  readonly handle: HandlerData | null;
}

/** A classification that could not happen: acquisition or classification failed for one input. */
export interface ClassifyErrorInfo {
  readonly input: string;
  readonly code: string;
  readonly message: string;
  /** The rule whose classification failed, when the error concerns one rule's answer. */
  readonly rule?: string;
}

/** The jint machine report document. */
export interface Report {
  readonly tool: "jint";
  readonly version: string;
  readonly classifications: readonly Classification[];
  readonly findings: readonly Finding[];
  readonly errors: readonly ClassifyErrorInfo[];
  readonly notes: readonly string[];
}
