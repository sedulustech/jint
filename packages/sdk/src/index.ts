/**
 * Jint's public barrel — the SDK surface (design §2):
 *
 * Import { loadConfig, rules, lint } from "jint";
 *
 * The CLI resolves input through the same code path lint() uses — no drift between `jint src/` and
 * `lint({ input: "x" })`.
 */

export {
  findConfigFile,
  loadConfig,
  validateConfig,
  DEFAULT_CONFIG_PATH,
  CONFIG_SCHEMA,
  type ResolvedConfig,
} from "./config/load.ts";
export {
  lint,
  collectReport,
  type LintOptions,
  type LintReport,
  type RunPointer,
} from "./core/lint.ts";
export { pathBase, run, type PathBaseOptions, type RunOptions } from "./core/run.ts";
export { knownLanguages } from "./core/grammars/walk.ts";
export { VERSION } from "./core/version.ts";
export { abandonedWalkWorkers } from "./core/walk-pool.ts";
export { ENV_VARS, type EnvVar } from "./core/env.ts";
export {
  setupRun,
  writeRun,
  finishRun,
  runRecord,
  runStats,
  RUN_PARTIAL_SUFFIX,
  type Run,
  type RunSink,
  type RunStats,
  type RequestRecord,
  type RequestRecordSummary,
  type ManifestInput,
} from "./core/provider/debug.ts";
export { checkRunKnobs } from "./core/provider/pacer.ts";
export { runsBase } from "./core/provider/debug.ts";
export {
  AddressError,
  readClassification,
  readOriginal,
  reclassify,
  type OriginalRead,
} from "./ui/api.ts";
export {
  candidatesOf,
  decompose,
  type Candidate,
  type DecomposeOptions,
  type Decomposition,
} from "./ui/decompose.ts";
export { parseEdit, type ClassificationEdit } from "./ui/classify.ts";
export type { ClassificationRecord } from "./ui/classifications.ts";
export {
  serveApiRequest,
  requestsRoot,
  recentRuns,
  type RecentRun,
  type ApiOptions,
  type ApiCell,
  type RequestFile,
} from "./ui/api.ts";
export {
  startUi,
  compress,
  resolveDistDir,
  type UiServer,
  type StartUiOptions,
} from "./ui/serve.ts";
export { renderJson } from "./core/output/json.ts";
export { renderLines } from "./core/output/lines.ts";
export { selectionEcho, selectedElements, selectedOf } from "./core/output/echo.ts";
export type { EchoSelection, SelectedElement } from "./core/output/echo.ts";
export { REPORT_SCHEMA, LINE_SCHEMA } from "./core/output/report-schema.ts";
export { describeComposition, describeRule, describeRules } from "./core/output/rules.ts";
export { compileConfigRule } from "./config/load.ts";
export {
  defineRule,
  quote,
  resolveDeclaration,
  composeAll,
  composeRule,
  type AnyRuleDeclaration,
  type ElementText,
  type InputContext,
  type Composable,
  type Composition,
  type Elements,
  type Kind,
  type RuleDeclaration,
  type Target,
} from "./core/rules/spec.ts";
export { registerCustomRuleLoader } from "./core/rules/custom/loader.ts";
export { noRulesAdvice } from "./core/rules/custom/loader.ts";
export { selectRules, validateRuleSelection } from "./core/lint.ts";
export {
  assertEndpointKey,
  resolveEndpoint,
  DEFAULT_URL,
  type EndpointChoice,
  type Endpoint,
} from "./core/provider/endpoint.ts";
export { renderInputSummary, type InputSummary, type InputStats } from "./core/input/stats.ts";
export { walkScopes, configScopeAdmits, type OwnedScope } from "./core/scope.ts";
export { defineConfig, validateCustomRule, type CustomRule } from "./core/rules/custom/schema.ts";
export { createClassifier, type ClassifierConfig } from "./core/provider/client.ts";
export { classify, type ClassifyOptions, type ClassifyOutcome } from "./core/classify.ts";
export { askRelations, type AskedRelations, type AskOptions } from "./core/relations/ask.ts";
export {
  createRelations,
  defaultText,
  type RelationEdge,
  type RelationKind,
  type RelationSubject,
  type Relations,
  type RelationsOptions,
  type RelationsState,
} from "./core/relations/relations.ts";
export type { LspServer } from "./core/lsp/servers.ts";
export { innermostContaining } from "./core/rules/classify.ts";
// capture (verb): extraction without the classifier - the BYOG iterate-on-a-known-language loop
// captureFor: the config-aware scope over the same walk (run's resolution seams, still no classifier)
export {
  capture,
  captureFor,
  captureStreamFor,
  type CapturedElement,
  type CaptureForOptions,
  type ConfiguredCapture,
  type ConfiguredCaptureStream,
} from "./core/grammars/capture.ts";
export type { Inventory, InventoryElement, Capture } from "./core/grammars/walk.ts";
export { explain, type ExplainOptions, type ExplainedQuestion } from "./core/explain.ts";
export { COVERAGE_ACTION_MESSAGE } from "./core/coverage.ts";
export type {
  Element,
  FileElement,
  FunctionElement,
  ClassElement,
  MethodElement,
  TypeElement,
  BindingElement,
  ImportElement,
  CommentElement,
  DocstringOwner,
  Span,
  ClassifiedAnswer,
} from "@jint/contract";
export {
  ClassifyError,
  InternalError,
  SetupError,
  type ClassifyErrorCode,
  type SetupDetail,
  type SetupErrorCode,
  type Rule,
  type ScoreRubric,
  type ChoiceOptions,
  type RuleKind,
  type RuleTarget,
  type HandleResult,
  type QuestionSchema,
  type Classification,
  type RefusedClassification,
  type ValuedClassification,
  type Finding,
  type Severity,
  type InputKind,
  type Subject,
  type SubjectState,
  type AnyState,
  type Classifier,
  type LintEvent,
} from "./core/types.ts";

/** The rule surface: select by name in jint.config.json, spread programmatically. */

/** The agent skills that ship with jint, and writing them to a directory. */
export { SKILL_FILES, exportSkills } from "./skills.ts";

/** The docs that ship with jint, listed and read by name. */
export { DOC_FILES, listDocs, readDoc } from "./docs.ts";
