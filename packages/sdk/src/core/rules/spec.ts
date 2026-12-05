/**
 * A rule spec is the declarative rule plus one option: any of its three composable fields may be a
 * function of the element being measured. The resolver turns a spec back into the schema the engine
 * already consumes; every function field is called in exactly one place here.
 */

import { TARGET_KIND } from "../grammars/shared.ts";
import type {
  AnyRuleSpec,
  Composable,
  Element,
  Elements,
  Kind,
  RuleLike,
  RuleSchema,
  RuleSchemaOf,
  RuleSpec,
  Span,
  Target,
} from "@jint/contract";

// The spec's field types live in the contract, where a domain package can reach them.
export type { AnyRuleSpec, Composable, Elements, Kind, RuleLike, RuleSchemaOf, RuleSpec, Target };

/** A rule's identity, typed so `target` decides the element its fields receive. */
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

/** One element of the target's shape, with no source: enough to call a composing function. */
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
): RuleSchema;
export function resolveRuleSpec(spec: RuleSchema, element: Element): RuleSchema;
export function resolveRuleSpec(spec: AnyRuleSpec, element: Element): RuleSchema;
export function resolveRuleSpec(spec: AnyRuleSpec | RuleSchema, element: Element): RuleSchema {
  const instructions =
    typeof spec.instructions === "function"
      ? spec.instructions(element as never)
      : spec.instructions;
  const criteria =
    typeof spec.criteria === "function" ? spec.criteria(element as never) : spec.criteria;
  const handle = typeof spec.handle === "function" ? spec.handle(element as never) : spec.handle;
  const resolved: Record<string, unknown> = { ...spec };
  if (instructions !== undefined || "instructions" in spec) resolved.instructions = instructions;
  if (criteria !== undefined || "criteria" in spec) resolved.criteria = criteria;
  if (handle !== undefined || "handle" in spec) resolved.handle = handle;
  return resolved as RuleSchema;
}

/** The load-time resolver a compiled rule carries when its fields are composed from the element. */
export function resolverForSpec(spec: AnyRuleSpec): (element: Element) => RuleSchema {
  return (element) => resolveRuleSpec(spec, element);
}
