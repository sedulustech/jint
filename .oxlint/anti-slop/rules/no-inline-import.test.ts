import { describe, expect, test } from "bun:test";
import { fires } from "../../guards/probe.ts";

const RULE = "anti-slop(no-inline-import)";

describe("no-inline-import", () => {
  test("a path written in the source is flagged", () => {
    expect(
      fires('const { walk } = await import("./walk.ts");\nexport default walk;', "probe.ts", RULE),
    ).toBe(true);
  });

  test("a top-level import passes", () => {
    expect(fires('import { walk } from "./walk.ts";\nexport default walk;', "probe.ts", RULE)).toBe(
      false,
    );
  });

  test("a path from runtime data passes", () => {
    expect(fires("const mod = await import(abs);", "probe.ts", RULE)).toBe(false);
  });

  test("a template that substitutes nothing is a written path", () => {
    expect(
      fires("const mod = await import(`./walk.ts`);\nexport default mod;", "probe.ts", RULE),
    ).toBe(true);
  });

  test("a template built from a value passes", () => {
    expect(
      fires("const mod = await import(`./${name}.ts`);\nexport default mod;", "probe.ts", RULE),
    ).toBe(false);
  });

  test("the type form belongs to the built-in rule", () => {
    const out = fires('export type X = import("./y.ts").Y;', "probe.ts", RULE);
    expect(out).toBe(false);
    expect(
      fires(
        "const mod = await import(process.env.P);",
        "probe.ts",
        "typescript(consistent-type-imports)",
      ),
    ).toBe(false);
  });
});
