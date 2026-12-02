import { afterAll, describe, expect, jest, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  collectReport,
  lint,
  loadConfig,
  type Classifier,
  type ResolvedConfig,
} from "../packages/sdk/src/index.ts";
import { rmScratchTree, scratchDir } from "./helpers/dir.ts";

// The caller's named parts, e2e: the state a rule reads when the caller has its own text. The
// claims are the ones the API promises - the parts join the subject's state, they join each
// element's state beside its own source, a part may not name a state key, and a path run refuses
// them because it has one subject per file.

jest.setTimeout(60_000);

const ROOT_DIR = scratchDir("jint-state-parts");
afterAll(() => rmScratchTree(ROOT_DIR));

const PARAGRAPH_RULE = {
  name: "probe_paragraph",
  target: "markdown:paragraph",
  instructions: "probe",
  criteria: { true: "t", false: "f" },
  handle: { warn: { greater_than: 0.9 } },
};

function configFile(name: string, rules: readonly object[]): string {
  const path = join(ROOT_DIR, name);
  writeFileSync(path, JSON.stringify({ rules: { use: rules } }, null, 2));
  return path;
}

/** The stub transport: records the state each call was asked about, and answers 0.5. */
function recorder(seen: Record<string, unknown>[]): Classifier {
  return async (state, questions) => {
    seen.push(state as unknown as Record<string, unknown>);
    return Object.fromEntries(Object.keys(questions).map((key) => [key, { value: 0.5 }]));
  };
}

async function paragraphConfig(): Promise<ResolvedConfig> {
  return loadConfig(configFile("paragraph.jint.config.json", [PARAGRAPH_RULE]));
}

describe("stateParts — the caller's named parts", () => {
  test("a str run carries the parts in the subject's state", async () => {
    const seen: Record<string, unknown>[] = [];
    const config = await loadConfig(
      configFile("file-rule.jint.config.json", [
        { ...PARAGRAPH_RULE, name: "probe_file", target: "files" },
      ]),
    );
    await collectReport(
      lint({
        config,
        str: { content: "one line\n" },
        stateParts: { message: "one line\n" },
        classifier: recorder(seen),
      }),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ path: "str:stdin", message: "one line\n" });
  }, 60_000);

  test("each element carries the subject's parts beside its own source", async () => {
    const seen: Record<string, unknown>[] = [];
    const config = await paragraphConfig();
    const message = "First paragraph.\n\nSecond paragraph.\n";
    await collectReport(
      lint({
        config,
        str: { content: message },
        language: "markdown",
        stateParts: ({ text }) => ({ message: text }),
        classifier: recorder(seen),
      }),
    );
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const state of seen) expect(state["message"]).toBe(message);
    expect(seen.map((state) => state["source"])).toEqual(
      expect.arrayContaining(["First paragraph.\n", "Second paragraph.\n"]),
    );
  }, 60_000);

  test("a part may not name a key the state sets", async () => {
    const config = await paragraphConfig();
    await expect(
      collectReport(
        lint({
          config,
          str: { content: "one line\n" },
          stateParts: { path: "somewhere-else" },
          classifier: recorder([]),
        }),
      ),
    ).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  }, 60_000);

  test("a path run refuses the parts", async () => {
    const config = await paragraphConfig();
    const file = join(ROOT_DIR, "prose.md");
    writeFileSync(file, "One paragraph.\n");
    await expect(
      collectReport(
        lint({ config, input: file, stateParts: { message: "x" }, classifier: recorder([]) }),
      ),
    ).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  }, 60_000);
});
