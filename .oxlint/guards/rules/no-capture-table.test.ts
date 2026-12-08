import { describe, expect, test } from "bun:test";
import { SHARED_ELEMENT_CAPTURES } from "../../../packages/sdk/src/core/grammars/shared.ts";
import { fires } from "../probe.ts";
import { CAPTURES } from "./no-capture-table.ts";

const RULE = "guards(no-capture-table)";
const ENGINE = "packages/sdk/src/core/probe.ts";
const GRAMMAR = "packages/sdk/src/core/grammars/probe.ts";

describe("no-capture-table", () => {
  test("the vocabulary covers every shared capture", () => {
    for (const capture of SHARED_ELEMENT_CAPTURES)
      expect(CAPTURES.has(capture), capture).toBe(true);
  });

  test("a typed capture table is flagged anywhere in the engine", () => {
    expect(fires("const t: Record<Capture, string> = {};", ENGINE, RULE)).toBe(true);
    expect(fires("const s: ReadonlySet<Capture> = new Set();", ENGINE, RULE)).toBe(true);
  });

  test("a literal capture container is flagged anywhere in the engine", () => {
    expect(fires('const s = new Set(["function", "method"]);', ENGINE, RULE)).toBe(true);
    expect(fires('const m = new Map([["function", 1]]);', ENGINE, RULE)).toBe(true);
  });

  test("a capture switch arm is flagged anywhere in the engine", () => {
    expect(fires('switch (kind) {\n  case "function":\n    return 1;\n}', ENGINE, RULE)).toBe(true);
  });

  test("a quoted capture key is flagged anywhere in the engine", () => {
    expect(fires('const t = { "function": 1 };', ENGINE, RULE)).toBe(true);
  });

  test("an unquoted capture key counts in the grammar directory only", () => {
    expect(fires("const t = { method: 1 };", GRAMMAR, RULE)).toBe(true);
    expect(fires("const t = { method: 1 };", ENGINE, RULE)).toBe(false);
  });

  test("an ordinary key that happens to be a capture name passes outside the grammar directory", () => {
    expect(
      fires('const init = { method: "POST", body: encode(options.body) };', ENGINE, RULE),
    ).toBe(false);
  });

  test("a rules domain and the contract are in scope", () => {
    expect(fires('const t = { "function": 1 };', "packages/rules/node/src/index.ts", RULE)).toBe(
      true,
    );
    expect(
      fires("const t: Record<Capture, string> = {};", "packages/contract/src/x.ts", RULE),
    ).toBe(true);
  });

  test("a container filled over later statements is read", () => {
    expect(fires('const t = new Map();\nt.set("function", 1);', ENGINE, RULE)).toBe(true);
    expect(fires('const s = new Set();\ns.add("method");', ENGINE, RULE)).toBe(true);
  });

  test("a key held in a constant is resolved", () => {
    expect(fires('const F = "function";\nconst t = { [F]: 1 };', ENGINE, RULE)).toBe(true);
    expect(
      fires('const F = "function";\nswitch (k) {\n  case F:\n    return 1;\n}', ENGINE, RULE),
    ).toBe(true);
  });

  test("a table typed by the contract's own word is read", () => {
    expect(fires("const t: Record<SharedCapture, string> = {};", ENGINE, RULE)).toBe(true);
  });

  test("an ordinary map and an ordinary constant pass", () => {
    expect(fires('const t = new Map();\nt.set("other", 1);', ENGINE, RULE)).toBe(false);
    expect(fires('const K = "file";\nconst t = { [K]: 1 };', ENGINE, RULE)).toBe(false);
  });

  test("the contract and the tests are out of scope", () => {
    expect(
      fires('const t = { "function": 1 };', "packages/sdk/src/core/grammars/shared.ts", RULE),
    ).toBe(false);
    expect(fires('const s = new Set(["function"]);', "packages/sdk/src/core/x.test.ts", RULE)).toBe(
      false,
    );
  });
});
