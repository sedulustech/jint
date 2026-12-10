/**
 * A rule declaration is the declarative rule plus one option: any of its three composable fields
 * may be a function of the element being measured. It lives in the contract, not the SDK, so a rule
 * domain needs no dependency on the engine to author one.
 */

import type {
  GrammarElement,
  BindingElement,
  ClassElement,
  CommentElement,
  Element,
  FileElement,
  FunctionElement,
  ImportElement,
  MethodElement,
  TypeElement,
} from "./report.ts";
import type { RuleSchema as DeclaredRule } from "./schema.ts";

/** One walked element and the text it covers: what a composed field may quote. */
export interface ElementText {
  /** The grammar's capture name, the element's kind. */
  readonly kind: string;
  readonly span: {
    readonly start: { readonly line: number };
    readonly end: { readonly line: number };
  };
  readonly content: string;
}

/** The input an element came from: its whole text, and every element the walk produced. */
export interface InputContext {
  readonly path: string;
  readonly content: string;
  readonly elements: readonly ElementText[];
}

/** A field's value, or a function of the element, its text, and the input it sits in. */
export type Composable<T, E> = T | ((element: E, text: string, input: InputContext) => T);

/** A text set apart, so a question names its subject instead of pointing at the state. */
export function quote(text: string): string {
  return `«${text}»`;
}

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
  /** A markdown paragraph: the subject a documentation rule reads. */
  "markdown:paragraph": GrammarElement;
}

/** A target the engine can route; a plugin adds one by declaring more of `Elements`. */
export type Target = keyof Elements;

/** The three question kinds a rule can take; `kind` absent means noul. */
export type Kind = NonNullable<DeclaredRule["kind"]>;

export type RuleSchemaOf<K extends Kind> = K extends "noul"
  ? Extract<DeclaredRule, { kind?: "noul" }>
  : Extract<DeclaredRule, { kind: K }>;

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
  /** The question kind; absent means noul, as in the schema. */
  readonly kind?: K;
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  readonly includePath?: boolean;
}

/**
 * The widest declaration a resolver accepts: one member per target, so a field's parameter keeps
 * the element type of the target its declaration names. Use the generic form when the target is
 * known at the call site.
 */
export type AnyRuleDeclaration = {
  [T in Target]: { [K in Kind]: RuleDeclaration<T, K> }[Kind];
}[Target];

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
  input: InputContext,
): DeclaredRule;
export function resolveDeclaration(
  declaration: DeclaredRule,
  element: Element,
  text: string,
  input: InputContext,
): DeclaredRule;
export function resolveDeclaration(
  declaration: AnyRuleDeclaration,
  element: Element,
  text: string,
  input: InputContext,
): DeclaredRule;
/** A caller with no input in hand: the fields compose against an empty context. */
export function resolveDeclaration(
  declaration: AnyRuleDeclaration | DeclaredRule,
  element: Element,
  text: string,
): DeclaredRule;
export function resolveDeclaration(
  declaration: AnyRuleDeclaration | DeclaredRule,
  element: Element,
  text: string,
  input: InputContext = { path: "", content: text, elements: [] },
): DeclaredRule {
  const { instructions, criteria, handle } = declaration;
  const resolved: Record<string, unknown> = { ...declaration };
  if (typeof instructions === "function")
    resolved.instructions = instructions(element as never, text, input);
  if (typeof criteria === "function") resolved.criteria = criteria(element as never, text, input);
  if (typeof handle === "function") resolved.handle = handle(element as never, text, input);
  return resolved as DeclaredRule;
}
