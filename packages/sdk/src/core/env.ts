/**
 * The environment variables jint reads, the one list the reference page is generated from. The lint
 * rule guards/env-var-declared keeps it whole: a variable the source reads that is not here, and
 * not named as internal in that rule, fails the lint.
 */

export interface EnvVar {
  readonly name: string;
  /** What a run uses when the variable is unset. */
  readonly default: string;
  readonly meaning: string;
}

export const ENV_VARS: readonly EnvVar[] = [
  {
    name: "OPENAI_API_KEY",
    default: "none",
    meaning: "The key for `api.openai.com`. jint sends it nowhere else.",
  },
  {
    name: "GEMINI_API_KEY",
    default: "none",
    meaning:
      "The key for Google's Gemini Decisions API. jint sends it nowhere else; `OPENAI_API_KEY` wins when both are set and `JINT_API_URL` names neither.",
  },
  {
    name: "JINT_API_URL",
    default: "OpenAI's Decisions API",
    meaning:
      "The endpoint. Its last segment names the protocol. See [models and endpoints](../endpoints.md).",
  },
  {
    name: "JINT_API_KEY",
    default: "none",
    meaning: "The key for the url in `JINT_API_URL`. It wins over `OPENAI_API_KEY`.",
  },
  {
    name: "JINT_API_MODEL",
    default: "`gpt-6-luna` on `/decisions`, `gemini-decision-1` on Google's host",
    meaning: "The model to ask. A `/v1/systemone` server needs it, except TypeSafe's own host.",
  },
  {
    name: "JINT_RUNS_DIR",
    default: "`~/.jint/runs`",
    meaning: "The directory where jint records runs.",
  },
  {
    name: "JINT_CACHE_DIR",
    default: "`~/.jint/cache`",
    meaning: "The directory of the answer cache.",
  },
  {
    name: "JINT_GRAMMAR_DIR",
    default: "`~/.jint/grammars`",
    meaning: "The directory of custom grammars. A run stops when it names one that does not exist.",
  },
  {
    name: "JINT_WALK_WORKERS",
    default: "the cores available, less one, at most 8, once a run has 64 files to parse",
    meaning:
      "The threads that parse files. `1` parses on the main thread; a larger number forces that many threads.",
  },
  {
    name: "JINT_UI_HOST",
    default: "`127.0.0.1`",
    meaning: "The host that `jint ui serve` binds. Give a host, not `host:port`.",
  },
  {
    name: "JINT_UI_PORT",
    default: "a free port",
    meaning: "The port that `jint ui serve` binds.",
  },
  {
    name: "PATH",
    default: "the process's PATH",
    meaning:
      "Where jint looks for a language server program - `tsc`, for TypeScript - before it can answer a rule's relations.",
  },
  {
    name: "JINT_LOG_LEVEL",
    default: "`off`",
    meaning: "The log level on stderr: `debug`, `info`, `warn`, `error` or `off`.",
  },
];
