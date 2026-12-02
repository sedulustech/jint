/**
 * Input inference and resolution (design §3, §4): the kind is inferred by path shape, never by
 * content —
 *
 * On-disk directory -> dir (walked into file subjects); on-disk file -> file (even a patch file: a
 * file is just a file — jint never parses a VCS; a non-source extension fails MISSING_GRAMMAR in
 * the file subject); missing path -> ENTRYPOINT_NOT_FOUND
 *
 * The only input whose kind cannot be inferred is piped stdin; the CLI declares it with a noun
 * (jint str - for source, jint paths - for a path list). Both the CLI and the SDK go through
 * resolveInput — no drift. Jint never shells out and never parses a VCS: the caller owns the VCS
 * (their pipeline pipes the path list: git diff --name-only HEAD~1 | jint paths -).
 */

import { stat } from "node:fs/promises";
import { knownLanguages, EMBEDDED, type GrammarRegistry } from "../grammars/walk.ts";
import { SetupError, type InputKind, type Subject } from "../types.ts";
import { walkDir, type OwnedScope } from "./dir.ts";
import { fileSubject } from "./file.ts";
import type { InputStats } from "./stats.ts";

export interface InputOptions {
  input: string | string[];
  inputType?: InputKind;
  /** Extra input exclusions (config exclude + CLI --exclude union). */
  exclude?: readonly string[];
  /**
   * The walk's scopes (walk-union): config scope + one scope per rule include. Only matching paths
   * yield; the config scope with zero patterns = everything not excluded.
   */
  include?: readonly OwnedScope[];
  /** Config-scope basis: the input's path relative to the config dir (the walk's path prefix). */
  scopeBase?: string;
  /** The walk's secret-shaped denylist (config secretDenylist; default = the built-in denylist). */
  secretDenylist?: readonly string[];
  /** Walk coverage notes (the denylist's one-note-per-class skips); absent = silent. */
  onNote?: (note: string) => void;
  /**
   * The input accounting accumulator the dir walk feeds (run.input; the stderr human line). Absent
   * = walkDir keeps its own (counting nothing for the caller). Explicit single files count
   * discovered+included on success; a file input that FAILS (MISSING_GRAMMAR et al.) throws before
   * any counting - the run fails loud, the accounting rides the failure.
   */
  stats?: InputStats;
  /**
   * The registry the input's grammar routing reads: the file subject's unknown-language check and
   * its "valid" detail come from HERE, not from any module state. Absent = the embedded base (no
   * run in hand).
   */
  registry?: GrammarRegistry;
  /**
   * Whether a file needs a grammar to be measured (an element-target rule is in scope for it).
   * Absent = every file requires a grammar. A grammar-less file with requireGrammar false measures
   * as raw source; with requireGrammar true it fails MISSING_GRAMMAR, naming the grammars.
   */
  requireGrammarFor?: (path: string) => boolean;
}

/** Path-shape inference only: directory -> dir, file -> file, anything else is not found. */
export async function inferKind(input: string): Promise<InputKind> {
  const info = await stat(input).catch((cause: unknown) => {
    throw new SetupError("ENTRYPOINT_NOT_FOUND", `input not found: ${input}`, { cause });
  });
  if (info?.isDirectory()) return "dir";
  if (info?.isFile()) return "file";
  throw new SetupError("ENTRYPOINT_NOT_FOUND", `input not found: ${input}`);
}

export function resolveInput(options: InputOptions): AsyncIterable<Subject> {
  const { input, inputType, exclude, include } = options;
  return (async function* () {
    if (Array.isArray(input)) {
      for (const path of input) {
        const subject = await fileSubject(path, {
          requireGrammar: options.requireGrammarFor?.(path) ?? true,
          registry: options.registry,
        });
        options.stats?.markDiscovered();
        options.stats?.markIncluded();
        yield subject;
      }
      return;
    }
    const kind = inputType ?? (await inferKind(input));
    if (kind === "file") {
      const subject = await fileSubject(input, {
        requireGrammar: options.requireGrammarFor?.(input) ?? true,
        registry: options.registry,
      });
      options.stats?.markDiscovered();
      options.stats?.markIncluded();
      yield subject;
      return;
    }
    if (kind === "dir") {
      yield* walkDir(
        input,
        exclude,
        options.scopeBase,
        include,
        options.secretDenylist,
        options.onNote,
        options.stats,
      );
      return;
    }
    throw new SetupError("MISSING_GRAMMAR", `not a source-language file: ${input}`, {
      detail: { kind: "unknown-language", valid: knownLanguages(options.registry ?? EMBEDDED) },
    });
  })();
}
