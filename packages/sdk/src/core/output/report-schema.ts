import { Type, type Static } from "@sinclair/typebox";
import type {
  ClassifyErrorInfo,
  Finding,
  Classification,
  Report as ContractReport,
} from "@jint/contract";

const SPAN_SCHEMA = Type.Object({
  start: Type.Object({ line: Type.Number(), column: Type.Number() }),
  end: Type.Object({ line: Type.Number(), column: Type.Number() }),
  startByte: Type.Number(),
  endByte: Type.Number(),
});

const ELEMENT_BASE = {
  span: SPAN_SCHEMA,
  label: Type.String(),
  parent: Type.Optional(Type.String()),
};

export const ELEMENT_SCHEMA = Type.Union([
  Type.Object({ kind: Type.Literal("file"), ...ELEMENT_BASE }),
  Type.Object({
    kind: Type.Literal("function"),
    ...ELEMENT_BASE,
    name: Type.Optional(Type.String()),
  }),
  Type.Object({ kind: Type.Literal("class"), ...ELEMENT_BASE, name: Type.Optional(Type.String()) }),
  Type.Object({
    kind: Type.Literal("method"),
    ...ELEMENT_BASE,
    name: Type.Optional(Type.String()),
  }),
  Type.Object({ kind: Type.Literal("type"), ...ELEMENT_BASE, name: Type.Optional(Type.String()) }),
  Type.Object({
    kind: Type.Literal("binding"),
    ...ELEMENT_BASE,
    name: Type.Optional(Type.String()),
  }),
  Type.Object({ kind: Type.Literal("import"), ...ELEMENT_BASE }),
  // the open namespace: a grammar capture's element - kind is its capture name
  Type.Object({ kind: Type.String(), ...ELEMENT_BASE, name: Type.Optional(Type.String()) }),
  Type.Object({
    kind: Type.Literal("comment"),
    ...ELEMENT_BASE,
    docstringOf: Type.Optional(
      Type.Object({
        // derived from the DocstringOwner vocabulary (the owner's capture, losslessly)
        kind: Type.Union([
          Type.Literal("module"),
          Type.Literal("function"),
          Type.Literal("class"),
          Type.Literal("method"),
          Type.Literal("type"),
          Type.Literal("binding"),
        ]),
        name: Type.String(),
      }),
    ),
  }),
]);

const CLASSIFICATION_BASE = {
  // The classification's own id: one short token, stable for the same rule, input and element.
  id: Type.String(),
  rule: Type.String(),
  input: Type.String(),
  // The measured subject, fully typed. Absent only from the bare whole-source generator (no
  // source, no span); every report path attaches it.
  element: Type.Optional(ELEMENT_SCHEMA),
  // The answer cache served this reading: nothing was asked for it in this run.
  cached: Type.Optional(Type.Literal(true)),
};

const REFUSED_CLASSIFICATION_SCHEMA = Type.Object({
  ...CLASSIFICATION_BASE,
  refused: Type.Literal(true),
});

export const CLASSIFICATION_SCHEMA = Type.Union([
  Type.Object({
    ...CLASSIFICATION_BASE,
    value: Type.Number(),
    probabilities: Type.Optional(Type.Record(Type.String(), Type.Number())),
    confidence: Type.Optional(Type.Number()),
    choice: Type.Optional(Type.String()),
  }),
  REFUSED_CLASSIFICATION_SCHEMA,
]);

// The severity vocabulary has one home: the contract's Severity type. The schema spells the
// same union for the report; the identity pin below makes any drift a typecheck failure.
const SEVERITY_SCHEMA = Type.Union([Type.Literal("error"), Type.Literal("warn")]);

export const FINDING_SCHEMA = Type.Object({
  rule: Type.String(),
  input: Type.String(),
  value: Type.Number(),
  severity: SEVERITY_SCHEMA,
  // The provider's own number on a score or choice answer; absent when it sent none.
  confidence: Type.Optional(Type.Number()),
  // Choice rules only: the selected option's label; value is that option's probability.
  choice: Type.Optional(Type.String()),
  // The answer cache served this reading: nothing was asked for it in this run.
  cached: Type.Optional(Type.Literal(true)),
  // The reading was too close to call and the rule's undecided tier fired.
  undecided: Type.Optional(Type.Literal(true)),
  // Custom tier only: the callback's remediation instruction to the caller — severity says
  // whether, message says how. Absent for noul and score (threshold-derived) findings.
  message: Type.Optional(Type.String()),
  // Element-scoped findings: the element's exact span; files-target findings lack it.
  location: Type.Optional(Type.Object({ input: Type.String(), span: SPAN_SCHEMA })),
  // The rule author's message attached at the fired handle tier; absent = a bare finding. The
  // criteria legend echo is gone: rubric prose never reaches findings.
  note: Type.Optional(Type.String()),
});

/**
 * The CLI's default stdout projection: one line per finding, whitespace-separated columns,
 * regex-parseable. All columns optional except rule/level/score.
 */
export const LINE_SCHEMA = Type.String({
  // path(@L<start>) or path(@L<start>-L<end>)  rule  level  score — two-space separators,
  // parseable. The element id never prints (run-scoped internal); files-target findings have no
  // anchor. The run id stays stderr-side: it prints once per run.
  pattern:
    "^\\s*\\S+(@L\\d+(-L\\d+)?)?\\s{2,}\\S+\\s{2,}(error|warn)\\s{2,}\\d+\\.\\d{2}(\\s{2,}\\(cached\\))?$",
});

export const CLASSIFY_ERROR_SCHEMA = Type.Object({
  input: Type.String(),
  code: Type.String(),
  message: Type.String(),
  rule: Type.Optional(Type.String()),
});

export const REPORT_SCHEMA = Type.Object({
  tool: Type.Literal("jint"),
  version: Type.String(),
  // The verdict of the run, and of each input file. It follows the exit code: an error finding or
  // an unjudged subject fails, a warning warns, nothing else passes. Optional: older reports lack it.
  status: Type.Optional(
    Type.Union([Type.Literal("pass"), Type.Literal("warn"), Type.Literal("fail")]),
  ),
  inputs: Type.Optional(
    Type.Array(
      Type.Object({
        input: Type.String(),
        status: Type.Union([Type.Literal("pass"), Type.Literal("warn"), Type.Literal("fail")]),
      }),
    ),
  ),
  // Additive: the run pointer into the run store (captures live in run.dir; the findings ->
  // judged-text join is finding.input == capture state.id). Optional: pre-pointer reports and
  // capture-less runs (no classifier call started) still parse.
  run: Type.Optional(
    Type.Object({
      // id/dir present exactly when a classifier call started a run; run.input rides whenever a
      // walk happened (the input accounting: how many files, and why not all were measured)
      id: Type.Optional(Type.String()),
      dir: Type.Optional(Type.String()),
      // what the run used: the model that answered, the wall time, the tokens summed over calls
      model: Type.Optional(Type.String()),
      durationMs: Type.Optional(Type.Integer()),
      // the run's page in the running UI server for this store; absent when no server runs
      url: Type.Optional(Type.String()),
      usage: Type.Optional(
        Type.Object({
          input: Type.Integer(),
          output: Type.Integer(),
          cached: Type.Integer(),
        }),
      ),
      input: Type.Optional(
        Type.Object({
          discovered: Type.Integer(),
          included: Type.Integer(),
          excluded: Type.Array(Type.Object({ glob: Type.String(), count: Type.Integer() })),
          skipped: Type.Array(Type.Object({ reason: Type.String(), count: Type.Integer() })),
        }),
      ),
    }),
  ),
  classifications: Type.Array(CLASSIFICATION_SCHEMA),
  findings: Type.Array(FINDING_SCHEMA),
  errors: Type.Array(CLASSIFY_ERROR_SCHEMA),
  notes: Type.Array(Type.String()),
  // The run's self-description: one digest per rule that ran (name, instructions, criteria,
  // compiled handle tiers incl. the author message). Absent from pre-rules reports; instructions
  // are absent from reports written before they were kept.
  rules: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.String(),
        instructions: Type.Optional(Type.String()),
        criteria: Type.Union([
          Type.Array(Type.String()),
          Type.Object({ true: Type.String(), false: Type.String() }),
          Type.Record(Type.String(), Type.String()),
          Type.Null(),
        ]),
        handle: Type.Union([Type.Object({}, { additionalProperties: true }), Type.Null()]),
      }),
    ),
  ),
});

export type Report = Static<typeof REPORT_SCHEMA>;

const _pinClassification: readonly Classification[] = [] as Static<typeof CLASSIFICATION_SCHEMA>[];
const _pinClassificationSchema: readonly Static<typeof CLASSIFICATION_SCHEMA>[] =
  [] as Classification[];
const _pinFinding: readonly Finding[] = [] as Static<typeof FINDING_SCHEMA>[];
const _pinFindingSchema: readonly Static<typeof FINDING_SCHEMA>[] = [] as Finding[];
const _pinError: readonly ClassifyErrorInfo[] = [] as Static<typeof CLASSIFY_ERROR_SCHEMA>[];
const _pinErrorSchema: readonly Static<typeof CLASSIFY_ERROR_SCHEMA>[] = [] as ClassifyErrorInfo[];
const _pinReport: ContractReport = {} as Static<typeof REPORT_SCHEMA>;
// Report itself pins one direction only — its contract arrays are readonly while Type.Array is
// mutable — but every element type above is pinned both ways, which is where the fields live.
void [
  _pinClassification,
  _pinClassificationSchema,
  _pinFinding,
  _pinFindingSchema,
  _pinError,
  _pinErrorSchema,
  _pinReport,
];
