import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ROOT = import.meta.dir.replace(/\/\.oxlint.*$/, "");

/**
 * Lint one file with this repo's config, at the path a rule's scope reads. The probe lives in a
 * temp tree, so a planted shape never touches the repo.
 */
export function lint(content: string, file: string): string {
  const dir = mkdtempSync(join(tmpdir(), "oxlint-guard-"));
  try {
    const target = join(dir, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    try {
      // --format pins the text a rule's test reads: a CI runner sets the environment that makes
      // oxlint print GitHub annotations instead.
      return execSync(
        `bunx --bun oxlint --format=default --config ${ROOT}/oxlint.config.ts ${dir} 2>&1`,
        {
          cwd: ROOT,
          encoding: "utf-8",
          timeout: 30_000,
        },
      );
    } catch (err) {
      const output = (err as { stdout?: string }).stdout;
      if (typeof output === "string") return output;
      throw err;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** True when the named rule reported at least once. */
export function fires(content: string, file: string, rule: string): boolean {
  return lint(content, file).includes(rule);
}
