/**
 * Config loading, two tiers behind one boundary: the declarative tier reads a plain JSON file (no
 * comments, no code) and the imperative tier imports a TS module. Validation or parse failure
 * becomes a named config error with joined, positioned messages. Handlers in the file are data —
 * typed by the question kind — and compile to their function form here, at the single data ->
 * function seam, where the cross-field checks (type match, map length, threshold order) live.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CHOICE_RULE_SCHEMA, NOUL_RULE_SCHEMA, RULE_SCHEMA } from "@jint/contract/schema";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import {} from "../core/grammars/grammars.ts";
import {} from "../core/grammars/query.ts";
import { closestName } from "../core/lint.ts";
import { checkRunKnobs } from "../core/provider/pacer.ts";
import { importConfigModule, noRulesAdvice } from "../core/rules/custom/loader.ts";
import { validateCustomRule, type CustomRule } from "../core/rules/custom/schema.ts";
import {
  compileComposition,
  resolveDeclaration,
  type AnyRuleDeclaration,
} from "../core/rules/spec.ts";
import { checkRuleScope, ruleMeasuresNothing } from "../core/scope.ts";
import { SetupError, type Rule, type SetupDetail } from "../core/types.ts";
import type { RuleSchema } from "@jint/contract";

export const DEFAULT_CONFIG_PATH = "jint.config.json";

/** Config files discovered in the working directory, in preference order. */
const CONFIG_FILES = ["jint.config.ts", "jint.config.json"] as const;

/** The first config file that exists, in preference order; null when there is none. */
export function findConfigFile(cwd = process.cwd()): string | null {
  for (const name of CONFIG_FILES) {
    if (existsSync(resolve(cwd, name))) return resolve(cwd, name);
  }
  return null;
}

/**
 * Schema of the config file's boundary — also emitted, verbatim, as the checked-in editor schema (a
 * generation script keeps them identical). Additional top-level keys (e.g. "$schema", consumers'
 * own metadata) are allowed and ignored.
 */

export const CONFIG_SCHEMA = Type.Object({
  $schema: Type.Optional(
    Type.String({ description: "The URL of this schema. Editors read it; jint ignores it." }),
  ),
  // Optional: rules-only probe configs are valid when the CLI supplies a path positional;
  // the run-level backstop still rejects an empty input as a config error.
  input: Type.Optional(
    Type.String({
      description: "The file or directory to measure. A path given to jint run overrides it.",
      examples: ["src/"],
    }),
  ),
  // The rules, and the scope they follow: include/exclude are the default scope of every rule and
  // the walk's file filter - a rule with no include of its own follows them, and a rule include
  // claims its files across them (docs/config.md). Same glob semantics as a rule's own scope.
  rules: Type.Optional(
    Type.Object(
      {
        include: Type.Optional(
          Type.Array(Type.String(), {
            description: "The files jint reads, and the default scope of every rule.",
            examples: [["**/*.ts"]],
          }),
        ),
        exclude: Type.Optional(
          Type.Array(Type.String(), {
            description: "The files jint skips. Exclude always wins over include.",
            examples: [["**/*.test.ts"]],
          }),
        ),
        use: Type.Optional(
          Type.Array(Type.Union([Type.String(), RULE_SCHEMA]), {
            description: "The rules to run: names from a rule domain, or full rule objects.",
            examples: [["is_greppable", "is_function_srp"]],
          }),
        ),
      },
      { description: "The rules to run, and the files they read." },
    ),
  ),
  // Secret-shaped denylist override for the directory walk (gitignore-flavored patterns,
  // negations allowed; default = the built-in frozen denylist). For repos that
  // legitimately lint secret-shaped files (e.g. .env.example): list the exceptions.
  secretDenylist: Type.Optional(
    Type.Array(Type.String(), {
      description: "Replaces the built-in denylist of secret-shaped files (gitignore patterns).",
      examples: [["!.env.example"]],
    }),
  ),
  // Run knobs: concurrency = in-flight ceiling. Floors are enforced with the other
  // cross-field checks so the error names the field.
  concurrency: Type.Optional(
    Type.Number({
      description: "The most classifier calls in flight, run-wide, at most 64.",
      default: 16,
      examples: [16],
    }),
  ),
  timeout: Type.Optional(
    Type.Number({
      description:
        "The time one classifier call may take, retries included, in seconds. Each attempt gets a third of it.",
      default: 30,
      examples: [30],
    }),
  ),
  maxInputTokens: Type.Optional(
    Type.Number({
      description:
        "The most input tokens the model accepts in one call. A call over it is skipped with a note. Unset: elements over 30000 tokens are skipped.",
      examples: [4096],
    }),
  ),
  charsPerToken: Type.Optional(
    Type.Number({
      description:
        "The characters of a request's JSON that count as one token, when sizing a call against maxInputTokens. Use a lower number for a model whose tokenizer splits code finely.",
      default: 4,
      examples: [2],
    }),
  ),
});

/** The normalized shape every config resolves to before lint runs. */
export interface ResolvedConfig {
  readonly input?: string;
  readonly rules: readonly Rule[];
  /** Inline callback rules from a TS config's rules array (validated); empty for the JSON tier. */
  readonly customRules?: readonly CustomRule[];
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  /** The walk's secret-shaped denylist (config override; default = the built-in denylist). */
  readonly secretDenylist?: readonly string[];
  /** In-flight classifier-call ceiling (the wall-clock knob; default 16, max 64). */
  readonly concurrency?: number;
  /** Per-call classifier timeout, seconds (default 30); a hung call becomes PROVIDER_TIMEOUT. */
  readonly timeout?: number;
  /** The model's input window in tokens; unset = the fixed 30000-token element backstop. */
  readonly maxInputTokens?: number;
  /** Characters of request JSON per token when sizing against maxInputTokens (default 4). */
  readonly charsPerToken?: number;
  /** Load-time scope warnings (a rule whose exclude cancels its include): surfaced as notes. */
  readonly warnings?: readonly string[];
}

/**
 * The public entry: dispatches on the config file's extension. Both tiers share the boundary and
 * differ only in how bytes become an object - read + parse for the declarative tier, gated import
 * for the imperative tier.
 */
export interface LoadOptions {
  /**
   * The compiled rule catalog: resolves a rule named by a bare string (the JSON tier). The sdk
   * knows no rules - the entry point supplies the catalog of every domain.
   */
  catalog?: Record<string, Rule>;
  /** True: a config with no rules is valid (the structure-only verbs never classify). */
  rulesOptional?: boolean;
}

export function loadConfig(
  path = DEFAULT_CONFIG_PATH,
  options?: LoadOptions,
): Promise<ResolvedConfig> {
  return path.endsWith(".ts") ? loadTsConfig(path, options) : loadDeclarativeConfig(path, options);
}

/**
 * The declarative tier: plain JSON (jint.config.json). Data only - the engine owns every behavior,
 * so nothing here executes and no gate is needed.
 */
export async function loadDeclarativeConfig(
  path: string,
  options?: LoadOptions,
): Promise<ResolvedConfig> {
  const abs = resolve(path);
  let text: string;
  try {
    text = readFileSync(abs, "utf8");
  } catch (e) {
    throw new SetupError("CONFIG_INVALID", `config file not found: ${path}`, { cause: e });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    throw new SetupError(
      "CONFIG_INVALID",
      `config file is not valid JSON: ${path}: ${detail} (plain JSON only — no comments, no trailing commas)`,
      { cause: e },
    );
  }
  return validateConfig(raw, path, options?.catalog, undefined, options?.rulesOptional);
}

/**
 * The imperative tier. The import gate allows only the virtual modules, and relative/absolute
 * files. Inline callback rules are extracted BEFORE the boundary check because they are code, not
 * data: they run through the custom engine at lint time, while the declarative entries around them
 * validate as JSON.
 */
export async function loadTsConfig(path: string, options?: LoadOptions): Promise<ResolvedConfig> {
  const abs = resolve(path);
  const raw = (await importConfigModule(abs)) as { rules?: { use?: unknown[] } };
  if (raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SetupError(
      "CONFIG_INVALID",
      `ts config must default-export defineConfig({...}): ${path}`,
    );
  }
  const customRules: CustomRule[] = [];
  const declarative = { ...(raw as Record<string, unknown>) };
  const rules = declarative.rules as { use?: unknown[] } | undefined;
  if (rules !== undefined && Array.isArray(rules.use)) {
    declarative.rules = {
      ...rules,
      use: rules.use.filter((entry) => {
        if (!isCallbackRule(entry)) return true;
        customRules.push(validateCustomRule(entry, path));
        return false;
      }),
    };
  }
  const resolved = validateConfig(
    declarative,
    path,
    options?.catalog,
    customRules,
    options?.rulesOptional,
  );
  // names are global across the two rule forms: a callback rule shadowing a declarative one (or
  // vice versa) in the same array is a config contradiction, fatal and named
  const declarativeNames = new Set(resolved.rules.map((rule) => rule.name));
  for (const rule of resolved.customRules ?? []) {
    if (declarativeNames.has(rule.name)) {
      throw new SetupError(
        "RULE_INVALID",
        'duplicate rule name "' +
          rule.name +
          '" in the rules tier (declarative and callback forms collide) — names are global',
      );
    }
  }
  return resolved;
}

/**
 * The extraction marker: a function can only be authored in TS, so any function field marks an
 * entry as the imperative tier's.
 */
function isCallbackRule(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null) return false;
  const r = entry as { classify?: unknown; state?: unknown; target?: unknown };
  return (
    typeof r.classify === "function" ||
    typeof r.state === "function" ||
    typeof r.target === "function"
  );
}

/**
 * True when an entry is a declaration whose fields are functions. The JSON schema cannot hold a
 * function, so such an entry is checked here by shape and validated in full when a subject exists.
 */
function isRuleDeclaration(entry: unknown): entry is AnyRuleDeclaration {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
  const fields = entry as Record<string, unknown>;
  if (typeof fields.name !== "string" || fields.name.length === 0) return false;
  const target = fields.target;
  if (typeof target !== "string" && !Array.isArray(target)) return false;
  return [fields.instructions, fields.criteria, fields.handle].some(
    (field) => typeof field === "function",
  );
}

function ruleEntries(raw: unknown): unknown[] | undefined {
  const entries = (raw as { rules?: { use?: unknown } }).rules?.use;
  return Array.isArray(entries) ? entries : undefined;
}

/**
 * Per-entry rule-schema errors, best branch per entry: a rule entry that fails the schema union
 * collapses into one generic message, so each entry is re-validated against its kind's branch here
 * and the branch that failed on fewer fields is the shape the author intended. Entries that are not
 * objects contribute nothing (the generic schema errors cover them).
 */
function ruleFieldErrors(raw: unknown): string[] {
  return (ruleEntries(raw) ?? [])
    .map((entry, i) => {
      if (typeof entry !== "object" || entry === null) return [];
      const branchErrors = [NOUL_RULE_SCHEMA, CHOICE_RULE_SCHEMA].map(
        (branch): [string, string][] =>
          [...Value.Errors(branch, entry)].map(
            (e) => [`/rules/use/${i}${e.path}`, e.message] as [string, string],
          ),
      );
      const intendedBranch = branchErrors.sort((a, b) => a.length - b.length)[0] ?? [];
      return intendedBranch.map(([p, msg]) => `${p} ${msg}`);
    })
    .flat();
}

/**
 * The boundary failed: name the exact field. The FIRST rule-path error becomes the invalid-rule
 * detail; a path outside a rule index (top-level schema problems) throws without one.
 */
/**
 * The detail a rule-path error carries: which rule entry, which field, and whether the entry holds
 * that field at all. Present-but-invalid and missing read differently downstream, so the flag is
 * computed only when both halves of the path are known.
 */
function invalidRuleDetail(raw: unknown): SetupDetail | undefined {
  const rulePath = (ruleFieldErrors(raw)[0] ?? "").match(/^\/rules\/use\/(\d+)\/(\S+)/);
  if (rulePath === null) return undefined;
  const field = rulePath[2];
  if (field === undefined) return undefined;
  const ruleIndex = Number(rulePath[1]);
  const entry = ruleEntries(raw)?.[ruleIndex];
  const present =
    entry !== undefined &&
    typeof entry === "object" &&
    entry !== null &&
    field in (entry as Record<string, unknown>);
  return { kind: "invalid-rule", ruleIndex, field, present };
}

function throwConfigInvalid(raw: unknown, source: string): never {
  const messages = [...Value.Errors(CONFIG_SCHEMA, raw)].map((err) =>
    err.path === "" ? "/ " + err.message : `${err.path} ${err.message}`,
  );
  const ruleErrors = ruleFieldErrors(raw);
  const detail = invalidRuleDetail(raw);
  throw new SetupError(
    "CONFIG_INVALID",
    `invalid config ${source}: ${[...ruleErrors, ...messages].join("; ")}`,
    {
      detail,
    },
  );
}

/** A declarative rule reads the element's source: a state it declares would be silently ignored. */
function rejectComposedState(entry: { readonly name: string }, source: string): void {
  const field = ["state", "classify"].find((key) => key in entry);
  if (field === undefined) return;
  throw new SetupError(
    "CONFIG_INVALID",
    `invalid config ${source}: rule '${entry.name}' ${field}: must be a function, and a JSON config cannot hold one - write the rule in jint.config.ts`,
  );
}

/**
 * Entries to compiled rules. A bare name selects a compiled catalog rule, an object declares a full
 * rule through the single compile seam. A repeated name is a config error naming both entries -
 * nothing wins silently - unless the later entry sets override: true, which replaces the earlier
 * one and is itself an error when there is nothing to replace. No entries is a config error that
 * lists the domains. An unknown name suggests the closest known one - names are how a consumer
 * selects rules, so a near-miss deserves a pointer, not just a rejection.
 */
function resolveRules(
  entries: readonly (string | Static<typeof RULE_SCHEMA> | AnyRuleDeclaration)[] | undefined,
  catalog: Record<string, Rule> | undefined,
  source: string,
  rulesOptional: boolean,
): Map<string, Rule> {
  const byName = new Map<string, Rule>();
  const at = new Map<string, number>();
  if (entries === undefined) {
    if (rulesOptional) return byName;
    throw new SetupError(
      "CONFIG_NO_RULES",
      `invalid config ${source}: no rules to run - the config declares no rules; ${noRulesAdvice()}`,
    );
  }
  entries.forEach((entry, index) => {
    const name = typeof entry === "string" ? entry : entry.name;
    const override = typeof entry !== "string" && "override" in entry && entry.override === true;
    const earlier = at.get(name);
    if (earlier !== undefined && !override) {
      throw new SetupError(
        "CONFIG_INVALID",
        `invalid config ${source}: rule '${name}' is declared twice (rules.use[${earlier}] and rules.use[${index}]) - drop one, or set override: true on rules.use[${index}] to replace rules.use[${earlier}]`,
      );
    }
    if (earlier === undefined && override) {
      throw new SetupError(
        "CONFIG_INVALID",
        `invalid config ${source}: rules.use[${index}] sets override: true but no earlier rule is named '${name}' - drop override`,
      );
    }
    at.set(name, index);
    if (typeof entry === "string") {
      const rule = catalog?.[entry];
      if (rule === undefined) {
        const valid = Object.keys(catalog ?? {});
        const suggest = closestName(entry, new Set(valid));
        throw new SetupError(
          "CONFIG_INVALID",
          `invalid config ${source}: unknown rule name '${entry}'${catalog === undefined ? " - no rule catalog was provided" : ""}`,
          {
            detail: {
              kind: "unknown-rule",
              valid,
              suggest,
            },
          },
        );
      }
      byName.set(entry, rule);
    } else {
      rejectComposedState(entry, source);
      const { override: _override, ...body } = entry as Static<typeof RULE_SCHEMA> & {
        override?: boolean;
      };
      byName.set(
        entry.name,
        compileConfigRule(body as Static<typeof RULE_SCHEMA> | AnyRuleDeclaration, source),
      );
    }
  });
  return byName;
}

/**
 * Extra top-level keys are ignored by the schema, so a top-level include/exclude would silently
 * measure files it meant to leave out, and a rules array would read as a schema error: say so and
 * name where the key belongs.
 */
function rejectRetiredShapes(raw: unknown, source: string): void {
  const config = raw as { rules?: unknown };
  if (Array.isArray(config.rules)) {
    throw new SetupError(
      "CONFIG_INVALID",
      `invalid config ${source}: rules is now an object - write rules: { use: [...] }; its include/exclude are the default scope of every rule`,
    );
  }
  const endpoint = ["apiKey", "url"].filter((key) => key in (raw as object));
  if (endpoint.length > 0) {
    throw new SetupError(
      "CONFIG_INVALID",
      `invalid config ${source}: ${endpoint.join(" and ")}: not config keys, because a config is committed - export JINT_API_KEY and JINT_API_URL (or OPENAI_API_KEY) instead`,
    );
  }
  const retired = ["include", "exclude"].filter((key) => key in (raw as object));
  if (retired.length === 0) return;
  throw new SetupError(
    "CONFIG_INVALID",
    `invalid config ${source}: top-level ${retired.join(" and ")} moved under rules - write rules: { ${retired.map((key) => `${key}: [...]`).join(", ")}, use: [...] }; they are the default scope of every rule, and a rule's own include/exclude still overrides them`,
  );
}

/**
 * The custom-rules argument arrives pre-validated: counted toward the non-empty-run guard, never
 * re-validated here. Static types derive from the same schema the boundary checks.
 */
/**
 * The config as the JSON schema reads it: declaration entries leave, and their rules are checked
 * elsewhere.
 */
function withoutDeclarations(raw: unknown, entries: ReturnType<typeof ruleEntries>): unknown {
  const listed = entries ?? [];
  const jsonEntries = listed.filter((entry) => !isRuleDeclaration(entry));
  if (entries === undefined || jsonEntries.length === listed.length) return raw;
  return {
    ...(raw as object),
    rules: {
      ...(raw as { rules?: object }).rules,
      use: jsonEntries.length > 0 ? jsonEntries : undefined,
    },
  };
}

/** Per-rule scope validation: a scope that cancels a rule entirely is legal, and warned. */
function scopeWarnings(rules: readonly (Rule | CustomRule)[], source: string): string[] {
  const warnings: string[] = [];
  for (const rule of rules) {
    if (rule.include === undefined && rule.exclude === undefined) continue;
    const scopeProblem = checkRuleScope(rule);
    if (scopeProblem !== null) {
      throw new SetupError(
        "CONFIG_INVALID",
        `invalid config ${source}: rule '${rule.name}' ${scopeProblem}`,
      );
    }
    if (ruleMeasuresNothing(rule)) {
      warnings.push(
        `rule '${rule.name}': exclude fully cancels include - the rule measures nothing (legal, but probably not what you meant)`,
      );
    }
  }
  return warnings;
}

/**
 * The run's resolved config: the rules, the path scope, and the run knobs, re-checked with a named
 * field.
 */
function resolvedConfig(
  parsed: Static<typeof CONFIG_SCHEMA>,
  rules: readonly Rule[],
  customRules: readonly CustomRule[],
  warnings: readonly string[],
  source: string,
): ResolvedConfig {
  const knobProblem = checkRunKnobs({
    concurrency: parsed.concurrency,
    timeout: parsed.timeout,
    maxInputTokens: parsed.maxInputTokens,
    charsPerToken: parsed.charsPerToken,
  });
  if (knobProblem !== null) {
    throw new SetupError("CONFIG_INVALID", `invalid config ${source}: ${knobProblem}`);
  }
  const resolved: { -readonly [K in keyof ResolvedConfig]: ResolvedConfig[K] } = {
    input: parsed.input ?? "",
    rules: [...rules],
    customRules,
    include: parsed.rules?.include ?? [],
    exclude: parsed.rules?.exclude ?? [],
  };
  if (parsed.secretDenylist !== undefined) resolved.secretDenylist = parsed.secretDenylist;
  if (parsed.concurrency !== undefined) resolved.concurrency = parsed.concurrency;
  if (parsed.timeout !== undefined) resolved.timeout = parsed.timeout;
  if (parsed.maxInputTokens !== undefined) resolved.maxInputTokens = parsed.maxInputTokens;
  if (parsed.charsPerToken !== undefined) resolved.charsPerToken = parsed.charsPerToken;
  if (warnings.length > 0) resolved.warnings = [...warnings];
  return resolved;
}

export function validateConfig(
  raw: unknown,
  source: string,
  catalog?: Record<string, Rule>,
  customRules: readonly CustomRule[] = [],
  rulesOptional = false,
): ResolvedConfig {
  const entries = ruleEntries(raw);
  const prepared = withoutDeclarations(raw, entries);
  rejectRetiredShapes(raw, source);
  if (!Value.Check(CONFIG_SCHEMA, prepared)) throwConfigInvalid(raw, source);
  const parsed = prepared as Static<typeof CONFIG_SCHEMA>;
  const byName = resolveRules(entries as never, catalog, source, rulesOptional);
  // A run that would measure nothing is fatal and named: an empty report must never look like
  // success — the resolved set has to be non-empty across both rule forms.
  if (byName.size === 0 && customRules.length === 0 && !rulesOptional) {
    throw new SetupError(
      "CONFIG_NO_RULES",
      `invalid config ${source}: no rules to run - declare at least one rule`,
    );
  }
  const warnings = scopeWarnings([...byName.values(), ...customRules], source);
  return resolvedConfig(parsed, [...byName.values()], customRules, warnings, source);
}

/**
 * The single seam every declarative rule passes through, so handler invariants are enforced exactly
 * once.
 */
export function compileConfigRule(
  declaration: Static<typeof RULE_SCHEMA> | AnyRuleDeclaration,
  source: string,
): Rule {
  // capture-address validation happens at LINT STARTUP against the merged registry - the user
  // grammar dir is not scanned at config load
  const kind = declaration.kind ?? "noul";
  // Direct optional properties: scope consumers gate on !== undefined, so absent and
  // present-undefined behave identically, and the manifest snapshot drops undefined under JSON.
  const identity = {
    name: declaration.name,
    target: declaration.target as Rule["target"],
    kind,
    include: declaration.include,
    exclude: declaration.exclude,
    includePath: declaration.includePath,
  };
  // A declared rule hands its own data back unchanged; a composed rule builds the schema per
  // subject. Neither compiles a handler here: the handler belongs to the composition that built it.
  if (isRuleDeclaration(declaration)) {
    return {
      ...identity,
      resolve: (element, text, input) => resolveDeclaration(declaration, element, text, input),
    };
  }
  const schema: RuleSchema = declaration;
  // A declared rule's composition is its own data, so its check belongs here: a bad tier or a
  // threshold outside (0, 1) fails at load, naming the rule and the field.
  compileComposition(identity.name, schema, `config ${source}`);
  return { ...identity, schema, resolve: () => schema };
}
