/**
 * TIER 1 - THE SHARED CAPTURE CONTRACT. The cross-grammar lingua franca: the eight capture names
 * every grammar may address, their typed element shapes (the contract's Element union), and the
 * DEFAULTS that carry the shared vocabulary's meaning. This file is the ONLY engine source allowed
 * to hold capture-keyed behavior (the structural guard test enforces that): everything else is a
 * #set! directive in the owning grammar's .scm.
 *
 * Promoting a word INTO this tier is a ceremony (a cross-grammar promise); a grammar-autonomous
 * capture needs NO registration here - its .scm declares its facts with capture.<name>.<knob>
 * directives and the engine resolves them at walk time.
 */

export const SHARED_ELEMENT_CAPTURES = [
  "function",
  "method",
  "class",
  "type",
  "binding",
  "comment",
  "import",
  "docstring",
] as const;

export type SharedCapture = (typeof SHARED_ELEMENT_CAPTURES)[number];

export const isSharedCapture = (capture: string): capture is SharedCapture =>
  (SHARED_ELEMENT_CAPTURES as readonly string[]).includes(capture);

/** Lane captures: internal runs, never contained elements - exempt from suppression. */
export const SHARED_LANES: ReadonlySet<string> = new Set(["comment", "import", "docstring"]);

/**
 * DEFAULT definition-ness (is a capture's candidate an ELEMENT, or an internal lane?): the shared
 * definitions are function/method/class/type/binding; the lanes are not elements. A grammar
 * OVERRIDES either with `(#set! "capture.<name>.definition" "true"|"false")`. Autonomous captures
 * have NO default - their .scm must declare, or the capture is inert (and the load gate says so
 * loudly).
 */
const SHARED_DEFINITION_DEFAULTS: Readonly<Record<SharedCapture, boolean>> = {
  function: true,
  method: true,
  class: true,
  type: true,
  binding: true,
  comment: false,
  import: false,
  docstring: false,
};

export function sharedDefinitionDefault(capture: string): boolean {
  if (!isSharedCapture(capture)) return false;
  return SHARED_DEFINITION_DEFAULTS[capture];
}

/** One capture's suppression shape, resolved per grammar by the suppression pass. */
export interface SuppressionShape {
  readonly absorbTail: number;
  readonly leaf: boolean;
}

export const SHARED_POLICY_DEFAULTS: Readonly<Record<string, SuppressionShape>> = {
  function: { absorbTail: 0, leaf: true },
  method: { absorbTail: 0, leaf: true },
  class: { absorbTail: 2, leaf: false },
  type: { absorbTail: 2, leaf: false },
  binding: { absorbTail: 2, leaf: true },
};

/** An autonomous capture's conservative default (undeclared): hide nothing, absorb nothing. */
export const AUTONOMOUS_POLICY_DEFAULT: SuppressionShape = { absorbTail: 0, leaf: false };

export function sharedPolicyDefault(capture: string): SuppressionShape {
  return SHARED_POLICY_DEFAULTS[capture] ?? AUTONOMOUS_POLICY_DEFAULT;
}

/**
 * The shared kinds' report shapes (tier-1): how each lingua-franca capture projects to the contract
 * Element. Autonomous captures never appear here - walk.ts projects them through the generic
 * element shape (kind = capture name) - so this table stays CLOSED over the shared names; the
 * structural guard fails if a capture-keyed behavior container appears anywhere else.
 */
export type ProjectionEntry = (
  element: {
    readonly name?: string;
    readonly docstringOf?: import("@jint/contract").DocstringOwner;
  },
  base: Omit<import("@jint/contract").Element, "kind">,
) => import("@jint/contract").Element;

/**
 * The capture kind behind each rule target (tier-1, beside the projection): a rule scoped to
 * "functions" measures the "function" capture. A composed rule is checked against a synthetic
 * element, and that element needs a kind before any unit exists.
 */
export const TARGET_KIND: Readonly<Record<string, string>> = {
  files: "file",
  functions: "function",
  classes: "class",
  methods: "method",
  types: "type",
  bindings: "binding",
  definitions: "function",
  comments: "comment",
  "loose-comments": "comment",
  imports: "import",
};

export const SHARED_PROJECTION: Readonly<Record<string, ProjectionEntry>> = {
  comment: (e, base) => ({ kind: "comment", ...base, docstringOf: e.docstringOf }),
  docstring: (e, base) => ({ kind: "comment", ...base, docstringOf: e.docstringOf }),
  type: (e, base) => ({ kind: "type", ...base, name: e.name }),
  binding: (e, base) => ({ kind: "binding", ...base, name: e.name }),
  import: (_e, base) => ({ kind: "import", ...base }),
  function: (e, base) => ({ kind: "function", ...base, name: e.name }),
  method: (e, base) => ({ kind: "method", ...base, name: e.name }),
  class: (e, base) => ({ kind: "class", ...base, name: e.name }),
};
