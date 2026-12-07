/**
 * A rule declaration is the declarative rule plus one option: any of its three composable fields
 * may be a function of the element being measured. The resolver turns a declaration into the schema
 * the engine consumes for one subject; every function field is called in exactly one place here.
 */

import { RULE_SCHEMA } from "@jint/contract/schema";
import { Value } from "@sinclair/typebox/value";
import { SetupError } from "../types.ts";
import { compileDataHandle, criteriaLabels, type Handle } from "./handle.ts";
import type { Rule } from "../types.ts";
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
  TypeElement,
} from "@jint/contract";

/** A field's value, or a function of the element and the text read by the classifier. */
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

export type RuleSchemaOf<K extends Kind> = K extends "noul"
  ? Extract<RuleSchema, { kind?: "noul" }>
  : Extract<RuleSchema, { kind: K }>;

type DeclarationFields<T extends Target, K extends Kind> = {
  [P in "instructions" | "criteria" | "handle"]: Composable<RuleSchemaOf<K>[P], Elements[T]>;
};

/** A rule whose fields may be composed from the element it measures. */
export interface RuleDeclaration<
  T extends Target,
  K extends Kind = "noul",
> extends DeclarationFields<T, K> {
  readonly name: string;
  readonly target: T;
  readonly kind?: K;
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  readonly includePath?: boolean;
}

/** The widest declaration the resolver accepts; use the generic form when the target is known. */
export type AnyRuleDeclaration = RuleDeclaration<Target, Kind>;

export const defineRule = <T extends Target, K extends Kind = "noul">(
  declaration: RuleDeclaration<T, K>,
): RuleDeclaration<T, K> => declaration;

/**
 * Resolve a declaration for one element: the only place that reads a composable field. A literal
 * passes through unchanged, so a declared rule produces the schema it was written with.
 */
export function resolveDeclaration<T extends Target, K extends Kind>(
  declaration: RuleDeclaration<T, K>,
  element: NoInfer<Elements[T]>,
  text: string,
): RuleSchema;
export function resolveDeclaration(
  declaration: RuleSchema,
  element: Element,
  text: string,
): RuleSchema;
export function resolveDeclaration(
  declaration: AnyRuleDeclaration,
  element: Element,
  text: string,
): RuleSchema;
export function resolveDeclaration(
  declaration: AnyRuleDeclaration | RuleSchema,
  element: Element,
  text: string,
): RuleSchema {
  const { instructions, criteria, handle } = declaration;
  const resolved: Record<string, unknown> = { ...declaration };
  if (typeof instructions === "function")
    resolved.instructions = instructions(element as never, text);
  if (typeof criteria === "function") resolved.criteria = criteria(element as never, text);
  if (typeof handle === "function") resolved.handle = handle(element as never, text);
  return resolved as RuleSchema;
}

/** One subject's composition: the schema the classifier reads, and the handle that reads its answer. */
export interface Composition {
  readonly schema: import("@jint/contract").RuleSchema;
  readonly handle: Handle;
}

/**
 * Build a rule's composition for one subject, and check it before anyone sends it. This is the only
 * moment the value exists: a declaration has no subject and no text, so load cannot check it. A run
 * stops on a bad composition, naming the rule and the subject - a rule that cannot compose is a
 * config defect, not a property of one unit.
 */
export function composeAll(
  rules: readonly Rule[],
  element: Element,
  text: string,
  subject: string,
): Map<string, Composition> {
  const by = new Map<string, Composition>();
  for (const rule of rules) by.set(rule.name, composeRule(rule, element, text, subject));
  return by;
}

export function composeRule(
  rule: Rule,
  element: Element,
  text: string,
  subject: string,
): Composition {
  return compileComposition(rule.name, rule.resolve(element, text), subject);
}

/**
 * The check lands here because a composed schema is the one value the engine cannot see at load: a
 * declaration has no subject and no text. The run stops on a bad one, before any request.
 */
export function compileComposition(
  ruleName: string,
  schema: import("@jint/contract").RuleSchema,
  subject: string,
): Composition {
  const [problem] = Value.Errors(RULE_SCHEMA, schema);
  if (problem !== undefined) {
    const at = problem.path === "" ? "" : ` at ${problem.path}`;
    throw new SetupError(
      "CONFIG_INVALID",
      `rule '${ruleName}' composed an invalid schema for ${subject}: ${problem.message}${at} - the value must hold the fields of a ${schema.kind ?? "noul"} rule`,
    );
  }
  return {
    schema,
    handle: compileDataHandle(
      schema.handle,
      ruleName,
      "composed rule",
      schema.kind ?? "noul",
      criteriaLabels(schema),
    ),
  };
}

export function questionId(ruleName: string, blockId: string): string {
  return `${ruleName} in ${blockId}`;
}
