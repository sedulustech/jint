import { describe, expect, test } from "bun:test";
import { EMBEDDED } from "../../grammars/grammars.ts";
import { decompose, projectElement, type InventoryElement } from "../../grammars/walk.ts";
import { absentRelations } from "../../relations/relations.ts";
import { resolveAllCustomTargets, runCustomRules } from "./execute.ts";
import { validateCustomRule, type CustomElement, type CustomRule } from "./schema.ts";
import type { AnyState, Classifier } from "../../types.ts";

const QUESTION = { instructions: "i", criteria: { true: "t", false: "f" } };

const CLI = `# CLI

### \`show\`

#### \`--json\`

print it as JSON

\`\`\`sh
jint show --json
\`\`\`

#### \`--quiet\`

print nothing
`;

async function inventoryOf(source: string, language: string): Promise<InventoryElement[]> {
  const inv = await decompose(source, language);
  return [...inv.definitions, ...inv.comments, ...inv.imports];
}

async function statesOf(
  rule: Pick<CustomRule, "target"> & { state: NonNullable<CustomRule["state"]> },
  source: string,
  language = "markdown",
): Promise<{ states: AnyState[]; notes: string[]; errors: string[] }> {
  const states: AnyState[] = [];
  const classifier: Classifier = async (state) => {
    states.push(JSON.parse(JSON.stringify(state)) as AnyState);
    return { is_rule: { value: 0.1 } };
  };
  const full = { name: "is_rule", handle: { warn: { greater_than: 0.5 } }, ...QUESTION, ...rule };
  const valid = validateCustomRule(full, "jint.config.ts");
  const inventory = new Map([["f", await inventoryOf(source, language)]]);
  const resolved = resolveAllCustomTargets([valid], inventory, undefined, EMBEDDED);
  const { events } = await runCustomRules(
    [valid],
    resolved,
    classifier,
    () => false,
    absentRelations(),
  );
  return {
    states,
    notes: events.flatMap((e) => (e.type === "note" ? [e.note] : [])),
    errors: events.flatMap((e) => (e.type === "error" ? [e.error.message] : [])),
  };
}

const example = (entry: CustomElement): string | undefined =>
  entry.parent?.getElements("markdown:code_block")[0]?.getElements("markdown:code")[0]?.source;

describe("a rule's state function", () => {
  test("composes from the parent, the name and the elements inside", async () => {
    const { states } = await statesOf(
      {
        target: "markdown:h4",
        state: (h4) => ({ command: h4.parent?.parent?.name, flag: h4.name, example: example(h4) }),
      },
      CLI,
    );
    expect(states as unknown).toEqual([
      { command: "`show`", flag: "`--json`", example: "jint show --json\n" },
      { command: "`show`", flag: "`--quiet`" },
    ]);
  });

  test("a part that was empty is one note per capture", async () => {
    const { notes } = await statesOf(
      {
        target: ["markdown:h3", "markdown:h4"],
        state: (entry) => ({ flag: entry.name, example: example(entry) }),
      },
      CLI,
    );
    expect(notes).toEqual([
      'custom rule "is_rule": example: empty in 1 of 1 h3',
      'custom rule "is_rule": example: empty in 1 of 2 h4',
    ]);
  });

  test("file.getElements() is each element at the top of the file, in file order", async () => {
    const { states } = await statesOf(
      {
        target: "functions",
        state: ({ file }) => ({
          order: file.getElements().map((e) => e.capture + " " + e.name),
        }),
      },
      'import a from "a";\n\n\n// loose\n\n\nclass A {\n  m() {}\n}\nexport function f() {}\n',
      "typescript",
    );
    expect(states as unknown).toEqual([
      { order: ["import undefined", "comment undefined", "class A", "function f"] },
    ]);
  });

  test("an element lists those directly inside it, and each names it as its parent", async () => {
    await statesOf(
      {
        target: "markdown:h4",
        state: (h4) => {
          expect(h4.parent!.getElements()).toContain(h4);
          for (const child of h4.parent!.getElements()) expect(child.parent).toBe(h4.parent);
          return {};
        },
      },
      CLI,
    ).then(({ states, errors }) => expect([states.length, errors]).toEqual([2, []]));
  });

  const PAGE = '---\ntitle: "A page"\nsidebar:\n  title: Short\n---\n\n# A\n\n## B\n\n## C\n';

  test("element is the one a target takes, found by its name among those directly inside", async () => {
    const { states } = await statesOf(
      {
        target: "markdown:h1",
        state: (h1) => ({
          title: h1.file.getElement("markdown:frontmatter").getElement("yaml:pair", "title").value,
          sections: h1.parent!.getElements("markdown:h2.section").map((section) => section.name),
        }),
      },
      PAGE,
    );
    expect(states as unknown).toEqual([{ title: "A page", sections: ["B", "C"] }]);
  });

  test("a selector looks at one level, in a file and in an element", async () => {
    const { states } = await statesOf(
      {
        target: "files",
        state: (file) => ({
          top: file.getElement("yaml:pair", "name").value,
          inside: file
            .getElement("yaml:pair", "author")
            .getElements("yaml:pair")
            .map((pair) => pair.value),
        }),
      },
      "name: a\nauthor:\n  name: b\n",
      "yaml",
    );
    expect(states as unknown).toEqual([{ top: "a", inside: ["b"] }]);
  });

  test("each entry of a list holds its own pairs, found by their key", async () => {
    const { states, errors } = await statesOf(
      {
        target: "files",
        state: (file) => ({
          steps: file
            .getElement("yaml:pair", "steps")
            .getElements("yaml:sequence_item")
            .map((step) =>
              step.getElements("yaml:pair").map(({ key, name, value }) => [key, name, value]),
            ),
          second: file
            .getElement("yaml:pair", "steps")
            .getElements("yaml:sequence_item")[1]!
            .getElement("yaml:pair", "run").value,
        }),
      },
      'steps:\n  - "name": Test\n    run: bun test\n  - name: Build\n    run: bun build\n',
      "yaml",
    );
    expect(errors).toEqual([]);
    expect(states as unknown).toEqual([
      {
        steps: [
          [
            ["name", null, "Test"],
            ["run", null, "bun test"],
          ],
          [
            ["name", null, "Build"],
            ["run", null, "bun build"],
          ],
        ],
        second: "bun build",
      },
    ]);
  });

  test("comments selects the comments, and not the definitions that own one", async () => {
    const { states } = await statesOf(
      {
        target: "classes",
        state: (self) => ({
          inside: self.getElements("comments").map((comment) => comment.source),
        }),
      },
      'class A:\n    """doc"""\n\n    # plain\n    def m(self):\n        """what m does"""\n',
      "python",
    );
    expect(states as unknown).toEqual([{ inside: ['"""doc"""', "# plain"] }]);
  });

  test("a files target judges the file", async () => {
    const { states } = await statesOf(
      {
        target: "files",
        state: (file) => ({
          same: file === file.file,
          title: file.getElement("markdown:frontmatter").getElement("yaml:pair", "title").value,
          sections: file.getElement("markdown:h1.section").getElements("markdown:h2.section")
            .length,
        }),
      },
      PAGE,
    );
    expect(states as unknown).toEqual([{ same: true, title: "A page", sections: 2 }]);
  });

  test("a file rule follows its scope, and its finding covers the file", () => {
    const rule = validateCustomRule(
      {
        name: "is_rule",
        ...QUESTION,
        target: "files",
        include: ["docs/**"],
        state: (file: CustomElement) => ({ text: file.source }),
        handle: { warn: { greater_than: 0.5 } },
      },
      "jint.config.ts",
    );
    const paths = ["docs/a.astro", "src/b.ts"];
    const resolved = resolveAllCustomTargets(
      [rule],
      new Map(paths.map((path) => [path, []])),
      new Map(paths.map((path) => [path, "one\ntwo\n"])),
    ).get(rule);
    const targets = resolved !== undefined && "targets" in resolved ? resolved.targets : [];
    expect(targets.map((t) => [t.path, t.id, t.capture, t.span.endByte])).toEqual([
      ["docs/a.astro", "L1-L3", "file", 8],
    ]);
  });

  test.each([
    ["markdown:table", undefined, 'the h1.section "A" has no markdown:table'],
    ["markdown:h2.section", "D", 'the h1.section "A" has no markdown:h2.section named "D"'],
    ["markdown:h2.section", undefined, 'the h1.section "A" has 2 markdown:h2.section'],
    ["files", undefined, 'the h1.section "A" holds elements, and a file is not one of them'],
    ["markdown:h22", undefined, 'does not emit "h22"'],
  ])("element %p %p throws", async (target, name, message) => {
    const { errors } = await statesOf(
      { target: "markdown:h1", state: (h1) => ({ e: h1.parent!.getElement(target, name) }) },
      PAGE,
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(message);
  });

  test("an element in a state is still valid JSON", async () => {
    const { states, errors } = await statesOf(
      { target: "markdown:h3", state: (h3) => ({ h3 }) },
      CLI,
    );
    expect(errors).toEqual([]);
    expect(states).toHaveLength(1);
  });

  test("a state that throws fails its element alone", async () => {
    const { states, errors } = await statesOf(
      {
        target: "markdown:h4",
        state: (h4) => ({ example: example(h4)!.trim() }),
      },
      CLI,
    );
    expect(states).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });
});

describe("an element reaches a rule and its report whole", () => {
  const DOCUMENTS: readonly (readonly [language: string, source: string])[] = [
    ["markdown", CLI],
    [
      "typescript",
      'import a from "a";\n// leads f\nexport function f() {\n  // inside\n}\nclass A {\n  m() {}\n}\nconst b = 1;\ntype T = 1;\n',
    ],
    ["python", 'class A:\n    """doc"""\n\n    def m(self):\n        """what m does"""\n'],
    ["c", "/// leads f\nint f(void) { return 1; }\n"],
  ];

  for (const [language, source] of DOCUMENTS) {
    test(language, async () => {
      const inventory = await inventoryOf(source, language);
      const seen: CustomElement[] = [];
      const rule: CustomRule = {
        name: "is_rule",
        target: (all) => all,
        ...QUESTION,
        state: (self) => {
          seen.push(self);
          return {};
        },
        handle: { warn: { greater_than: 0.5 } },
      };
      const resolved = resolveAllCustomTargets([rule], new Map([["f", inventory]]));
      const { events } = await runCustomRules(
        [rule],
        resolved,
        async () => ({ is_rule: { value: 0.1 } }),
        () => false,
        absentRelations(),
      );
      const reported = events.flatMap((e) =>
        e.type === "classification" ? [e.classification.element] : [],
      );
      expect(reported).toEqual(inventory.map((e) => projectElement(e, e.parent)));
      for (const [i, walked] of inventory.entries()) {
        const { content, nodeType: _nodeType, parent, ...rest } = walked;
        expect(seen[i]).toMatchObject(rest);
        expect([seen[i]!.source, seen[i]!.parent?.label]).toEqual([content, parent]);
      }
    });
  }
});

describe("a rule's question, at load", () => {
  const load = (patch: object) => () =>
    validateCustomRule(
      { name: "is_rule", target: "functions", handle: { warn: { greater_than: 0.5 } }, ...patch },
      "jint.config.ts",
    );
  const state = () => ({});

  test("state needs its instructions and criteria", () => {
    expect(load({ state })).toThrow("state needs instructions and criteria");
    expect(load({ ...QUESTION, state })).not.toThrow();
  });

  test("state and classify together are refused", () => {
    expect(load({ ...QUESTION, state, classify: state })).toThrow("state and classify");
  });

  test("neither is refused", () => {
    expect(load(QUESTION)).toThrow("missing state(target) or classify(target)");
  });
});
