/**
 * Which program answers a language's relations. One entry today, because one server answers
 * TypeScript: the compiler's own language-server mode. The command is resolved from PATH so a
 * caller never needs to know where a package manager put it; a test passes an absolute binary
 * instead of relying on PATH.
 */

import { statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { SetupError } from "../types.ts";
import type { ServerInfo } from "./client.ts";
import type { PositionEncoding } from "./position.ts";

/** How to start one language's server: a program and its arguments. */
export interface ServerSpec {
  readonly command: string;
  readonly args: readonly string[];
}

/** The servers jint drives. A language absent here has no server, and says so. */
export const SERVERS: Readonly<Record<string, ServerSpec>> = {
  typescript: { command: "tsc", args: ["--lsp", "--stdio"] },
  tsx: { command: "tsc", args: ["--lsp", "--stdio"] },
};

/**
 * What a caller passes to name the server instead of taking the default: a whole spec, so a program
 * with its own arguments needs no second field. Tests use it; a config entry will.
 */
export interface ServerOverride {
  readonly server?: ServerSpec;
}

const EXECUTE_BITS = 0o111;

function isExecutable(path: string): boolean {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat !== undefined && stat.isFile() && (stat.mode & EXECUTE_BITS) !== 0;
}

/** The absolute path of a program on PATH; a path the caller gave is checked as it is. */
export function resolveBinary(command: string): string | null {
  if (isAbsolute(command) || command.includes("/")) {
    const absolute = resolve(command);
    return isExecutable(absolute) ? absolute : null;
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, command);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/** The server a language needs, with its program resolved. */
export function serverFor(language: string, override: ServerOverride = {}): ServerSpec {
  const spec = override.server ?? SERVERS[language];
  if (spec === undefined) {
    throw new SetupError(
      "CONFIG_INVALID",
      `no language server for "${language}" - jint resolves relations for typescript and tsx today`,
    );
  }
  const binary = resolveBinary(spec.command);
  if (binary === null) {
    throw new SetupError(
      "CONFIG_INVALID",
      `the ${language} language server is "${spec.command}", which is not an executable file - install typescript (bun add -d typescript) or put "${spec.command}" on PATH`,
    );
  }
  return { command: binary, args: spec.args };
}

/** A server a session started: which language, which root, and what it reported about itself. */
export interface LspServer {
  readonly language: string;
  readonly root: string;
  readonly encoding: PositionEncoding;
  readonly serverInfo?: ServerInfo;
}
