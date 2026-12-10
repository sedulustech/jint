import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCustomGrammars, type GrammarRegistry } from "./grammars/grammars.ts";
import { EMBEDDED, languageOf } from "./grammars/walk.ts";
import { walkSubject } from "./rules/walk-subject.ts";
import { WalkPool, walkEach } from "./walk-pool.ts";
import type { Subject } from "./types.ts";

const SDK_SRC = join(import.meta.dir, "..");

function sourceFiles(dir: string, registry: GrammarRegistry = EMBEDDED): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && languageOf(registry, e.name) !== null)
    .map((e) => join(e.parentPath, e.name))
    .sort();
}

function subjectOf(path: string): Subject {
  return { source: "file", state: { path, content: readFileSync(path, "utf8"), id: "f" } };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Two walks of one file agree on everything but the ids, which each walk mints fresh. */
function sansIds<T>(value: T): T {
  if (Array.isArray(value)) return value.map(sansIds) as T;
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value).map(([key, inner]) => [
    key,
    key === "id" && typeof inner === "string" && UUID.test(inner) ? "" : sansIds(inner),
  ]);
  return Object.fromEntries(entries) as T;
}

const pools: WalkPool[] = [];
function pool(registry: GrammarRegistry, options: ConstructorParameters<typeof WalkPool>[1]) {
  const p = new WalkPool(registry, options);
  pools.push(p);
  return p;
}
afterEach(() => {
  for (const p of pools.splice(0)) p.close();
});

/**
 * The sdk walk test parses every file of the package twice, so its time grows with the package.
 * Alone it takes about 10ms a file. Under `bun test --parallel` every core runs a test file, and it
 * took up to 55ms a file. The limit is a budget per file, so it follows the file count.
 */
const SDK_FILES = sourceFiles(SDK_SRC);
const WALK_BUDGET_MS_PER_FILE = 100;

describe("walk pool output", () => {
  test(
    "every file of the sdk package walks to the same value in a worker as in-process",
    async () => {
      const subjects = SDK_FILES.map(subjectOf);
      expect(subjects.length).toBeGreaterThan(100);
      const workers = pool(EMBEDDED, { size: 3 });
      const pooled = await Promise.all(subjects.map((u) => workers.walk(u, {})));
      for (const [i, subject] of subjects.entries()) {
        const local = await walkSubject(subject, {});
        // strict: an undefined-valued key and a missing key differ
        expect(Bun.deepEquals(sansIds(pooled[i]!), sansIds(local), true), subject.state.path).toBe(
          true,
        );
      }
      expect(workers.abandonedCount).toBe(0);
    },
    SDK_FILES.length * WALK_BUDGET_MS_PER_FILE,
  );

  test("a custom grammar and its queries reach the workers through the registry value", async () => {
    const root = mkdtempSync(join(tmpdir(), "jint-pool-grammar-"));
    mkdirSync(join(root, "markdown"));
    const embedded = new URL("./grammars/embedded/markdown/", import.meta.url);
    for (const file of ["markdown.wasm"]) {
      writeFileSync(
        join(root, "markdown", file),
        new Uint8Array(await Bun.file(new URL(file, embedded)).arrayBuffer()),
      );
    }
    const scm = (await Bun.file(new URL("queries.scm", embedded)).text()) + "\n; user copy\n";
    writeFileSync(join(root, "markdown", "queries.scm"), scm);
    writeFileSync(join(root, "markdown", "extensions.json"), '[".md", ".usr"]');
    const registry = await loadCustomGrammars(root);
    const path = join(root, "note.usr");
    writeFileSync(path, "# Title\n\nA paragraph.\n\n## Part\n\nMore text.\n");
    const subject = subjectOf(path);
    const workers = pool(registry, { size: 2 });
    const pooled = await workers.walk(subject, {});
    expect(pooled.derived?.provenance.source).toBe("user");
    expect(pooled.inventory.length).toBeGreaterThan(0);
    expect(
      Bun.deepEquals(sansIds(pooled), sansIds(await walkSubject(subject, { registry })), true),
    ).toBe(true);
  });
});

describe("walkEach", () => {
  const subjectNumber = (i: number): Subject => ({
    source: "file",
    state: { path: `f${i}.py`, content: `def f${i}():\n    pass\n`, id: "f" },
  });

  test("yields each file's walk in source order, the same value as walking it in-process", async () => {
    const subjects = Array.from({ length: 30 }, (_, i) => subjectNumber(i));
    const seen: string[] = [];
    for await (const { subject, walked } of walkEach(subjects, EMBEDDED, {}, { workers: 2 })) {
      seen.push(subject.source === "file" ? subject.state.path : "");
      expect(sansIds(walked)).toEqual(sansIds(await walkSubject(subject, { registry: EMBEDDED })));
    }
    expect(seen).toEqual(subjects.map((u) => (u.source === "file" ? u.state.path : "")));
  });

  async function pulledBeforeFirstResult(limits: {
    inFlightFiles?: number;
    inFlightBytes?: number;
  }): Promise<{ pulled: number; total: number }> {
    let pulled = 0;
    async function* source(): AsyncGenerator<Subject> {
      for (let i = 0; i < 200; i++) {
        pulled++;
        yield subjectNumber(i);
      }
    }
    const walks = walkEach(source(), EMBEDDED, {}, { workers: 2, ...limits });
    await walks.next();
    const atFirst = pulled;
    let total = 1;
    for await (const _ of walks) total++;
    return { pulled: atFirst, total };
  }

  test("pulls only as many files ahead as it may keep in flight, however long the source", async () => {
    const { pulled, total } = await pulledBeforeFirstResult({ inFlightFiles: 10 });
    expect(pulled).toBeLessThanOrEqual(11);
    expect(total).toBe(200);
  });

  test("a file's source bytes count against the read-ahead, so a few large files keep it short", async () => {
    // each subject is about 25 bytes: 60 bytes in flight allows three files
    const { pulled, total } = await pulledBeforeFirstResult({ inFlightBytes: 60 });
    expect(pulled).toBeLessThanOrEqual(4);
    expect(total).toBe(200);
  });
});
