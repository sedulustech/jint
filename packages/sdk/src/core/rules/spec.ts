/**
 * A rule spec is the declarative rule plus one option: any of its three composable fields may be a
 * function of the element being measured. The resolver turns a spec back into the schema the engine
 * already consumes; every function field is called in exactly one place here.
 */

import { TARGET_KIND } from "../grammars/shared.ts";
import type {
  BindingElement,
  ClassElement,
  CommentElement,
  Element,
  FileElement,
  FunctionElement,
  ImportElement,
  MethodElement,
  RuleSchema,
  Span,
  TypeElement,
} from "@jint/contract";

/** A field whose value may be composed from the measured element. */
/** A field's value, or a function of the element and the text the classifier reads. */
export type Composable<T, E> = T | ((element: E, text: string) => T);

/** One element shape per target the engine can produce. */
export interface Elements {
  files: FileElement;
  functions: FunctionElement;
  classes: ClassElement;
  methods: MethodElement;
  types: TypeElement;
  bindings: BindingElement;
  definitions: FunctionElement | MethodElement | ClassElement | TypeElement | BindingElement;
  comments: CommentElement;
  "loose-comments": CommentElement;
  imports: ImportElement;
}

/** A target the engine can route; a plugin adds one by declaring more of `Elements`. */
export type Target = keyof Elements;

/** The three question kinds a rule can take; `kind` absent means noul. */
export type Kind = NonNullable<RuleSchema["kind"]>;

type RuleSchemaOf<K extends Kind> = K extends "noul"
  ? Extract<RuleSchema, { kind?: "noul" }>
  : Extract<RuleSchema, { kind: K }>;

type SpecFields<T extends Target, K extends Kind> = {
  [P in "instructions" | "criteria" | "handle"]: Composable<RuleSchemaOf<K>[P], Elements[T]>;
};

/** A rule whose fields may be composed from the element it measures. */
export interface RuleSpec<T extends Target, K extends Kind = "noul"> extends SpecFields<T, K> {
  readonly name: string;
  readonly target: T;
  readonly kind?: K;
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  readonly includePath?: boolean;
}

/** The widest spec the resolver accepts; use the generic form when the target is known. */
export type AnyRuleSpec = RuleSpec<Target, Kind>;

export const defineRule = <T extends Target, K extends Kind = "noul">(
  spec: RuleSpec<T, K>,
): RuleSpec<T, K> => spec;

/** An element the load-time check can hand a composing function before any unit exists. */
const SYNTHETIC_SPAN: Span = {
  start: { line: 1, column: 0 },
  end: { line: 1, column: 0 },
  startByte: 0,
  endByte: 0,
};

export function syntheticElement(target: Target | string): Element {
  const kind = TARGET_KIND[target] ?? target;
  const base = { kind, span: SYNTHETIC_SPAN, label: "synthetic" };
  return kind === "file" || kind === "import" ? base : { ...base, name: "example" };
}

/**
 * Resolve a spec for one element: the only place that reads a composable field. A literal passes
 * through unchanged, so a static spec produces the same schema it always did.
 */
export function resolveRuleSpec<T extends Target, K extends Kind>(
  spec: RuleSpec<T, K>,
  element: NoInfer<Elements[T]>,
  text: string,
): RuleSchema;
export function resolveRuleSpec(spec: RuleSchema, element: Element, text: string): RuleSchema;
export function resolveRuleSpec(spec: AnyRuleSpec, element: Element, text: string): RuleSchema;
export function resolveRuleSpec(
  spec: AnyRuleSpec | RuleSchema,
  element: Element,
  text: string,
): RuleSchema {
  const instructions =
    typeof spec.instructions === "function"
      ? spec.instructions(element as never, text)
      : spec.instructions;
  const criteria =
    typeof spec.criteria === "function" ? spec.criteria(element as never, text) : spec.criteria;
  const handle =
    typeof spec.handle === "function" ? spec.handle(element as never, text) : spec.handle;
  const resolved: Record<string, unknown> = { ...spec };
  if (instructions !== undefined || "instructions" in spec) resolved.instructions = instructions;
  if (criteria !== undefined || "criteria" in spec) resolved.criteria = criteria;
  if (handle !== undefined || "handle" in spec) resolved.handle = handle;
  return resolved as RuleSchema;
}

/** The load-time resolver a compiled rule carries when its fields are composed from the element. */
export function resolverForSpec(spec: AnyRuleSpec): (element: Element, text: string) => RuleSchema {
  return (element, text) => resolveRuleSpec(spec, element, text);
}
