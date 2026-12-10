/**
 * The source record: every embedded grammar names the upstream release its wasm came from, and that
 * upstream is an official tree-sitter org. A grammar from anywhere else needs a decision, not a
 * quiet addition.
 */

import { describe, expect, test } from "bun:test";
import sources from "./embedded/sources.json" with { type: "json" };
import { EMBEDDED } from "./grammars.ts";

const ORGS = ["tree-sitter", "tree-sitter-grammars"];
/** The org that owns this repo: a grammar of its own ships as a build, and the entry says so. */
const OURS = "sedulustech";

describe("embedded grammar sources", () => {
  test("every embedded grammar has a source and none is left over", () => {
    expect(Object.keys(sources).sort()).toEqual(Object.keys(EMBEDDED).sort());
  });

  const entries = Object.entries(sources) as [
    string,
    { repo: string; version: string; built?: string },
  ][];
  test.each(entries)("%s comes from a recorded source", (_id, source) => {
    const [org, repo] = source.repo.split("/");
    expect(source.version).toMatch(/^\d+\.\d+\.\d+$/);
    // A grammar of this repo's own: no official org publishes one, so the wasm is built from
    // source here, and the entry carries the command that built it.
    if (org === OURS) {
      expect(source.built).toBeDefined();
      return;
    }
    expect(ORGS).toContain(org!);
    expect(repo).toMatch(/^tree-sitter-[a-z]+$/);
  });
});
