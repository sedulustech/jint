# Task: let a rule compose its fields from the subject

A rule today is static JSON. Its `instructions` cannot mention the function it measures. A probe
showed the difference: the same text reads `fileExtension` at 0.90 when the question names
`fileExtension()`, and 0.04 when it says "this function". The engine already holds the element when
it builds the question, so the fix is to hand that element to the rule.

## The shape

Each of the three composable fields takes a value, or a function of the element. They are separate
decisions with separate owners, so there is no group and no `build`.

```ts
defineRule({
  name: "should_use_stdlib",
  target: "functions",
  instructions: (fn) =>
    `… Does \`${fn.name}()\` reimplement a function already present in the runtime stdlib?`,
  criteria: { true: "…", false: "…" },
  handle: { warn: { greater_than: 0.6 }, error: { greater_than: 0.75 } },
});
```

## Types

```ts
export type Composable<T, E> = T | ((element: E) => T);

/** Open map: a gate or plugin package adds its target with `declare module "@jint/sdk"`. */
export interface Elements {
  functions: FunctionElement;
  classes: ClassElement;
  comments: CommentElement;
  // one entry per target the engine can produce
}
export type Target = keyof Elements;

type RuleSchemaOf<K extends Kind> = Extract<RuleSchema, { kind: K }>;
type SpecFields<T extends Target, K extends Kind> = {
  [P in "instructions" | "criteria" | "handle"]: Composable<RuleSchemaOf<K>[P], Elements[T]>;
};
export interface RuleSpec<T extends Target, K extends Kind = "noul"> extends SpecFields<T, K> {
  readonly name: string;
  readonly target: T;
  readonly kind?: K;
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  readonly includePath?: boolean;
}

export const defineRule = <T extends Target, K extends Kind = "noul">(
  spec: RuleSpec<T, K>,
): RuleSpec<T, K> => spec;
```

The element types must describe what the engine already has. Read the element construction in
`packages/sdk/src/core/rules/classify.ts` and `packages/sdk/src/core/types.ts`, and the report's
`element` shape (`kind`, `span`, `label`, `name`). Do not invent fields the grammar does not
produce. A target absent from `Elements` is a compile error, and that is the point.

Derive every field type from `@jint/contract`'s `RuleSchema`. Do not write a second definition of
`handle` or `criteria`.

## Resolution

One place resolves a spec for an element: a plain function, `resolveRuleSpec(spec, element)`, that
returns a `RuleSchema`. Call `Value.Check(RULE_SCHEMA, …)` on the result at load time with a
synthetic element, so a bad function fails before a run spends a call. JSON configs carry literals
only; the function form is TypeScript's.

`typeof spec.instructions === "function"` appears once per field, inside that resolver. No other
module branches on the field's form.

## Tests

- a static rule produces the same `RuleSchema` it produces today;
- a rule whose `instructions` is a function produces two different texts for two elements;
- `@ts-expect-error` on a rule with `target: "nope"`, which must not typecheck;
- a function returning a malformed field fails with `CONFIG_INVALID` at load, before any call;
- a JSON config with literal fields still loads.

## Do not change

- `packages/rules/node/src/index.ts` — its wording is under measurement elsewhere.
- The input union, `createClient`, `store`, `state`/`composeState`. Separate branches.
- Behaviour for static rules: same trace, same values, same findings.

## Done means

- `bun run validate` clean, `bun test --parallel=8` green (1364 tests at HEAD; report the number).
- One commit: `sdk(feat): let a rule compose its fields from the subject`, body states the type names,
  the single resolution site, and the tests.
- No `--no-verify`. If the pre-commit hook fails on the provider key (it may in this environment),
  leave the change staged and report; do not bypass it.
