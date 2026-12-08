import { describe, expect, test } from "bun:test";
import { fires } from "../probe.ts";

const RULE = "guards(env-var-declared)";
const FILE = "packages/sdk/src/probe.ts";

describe("env-var-declared", () => {
  test("a declared variable passes, read either way", () => {
    expect(fires("const url = process.env.JINT_API_URL;", FILE, RULE)).toBe(false);
    expect(fires('const key = process.env["JINT_API_KEY"];', FILE, RULE)).toBe(false);
  });

  test("an undeclared variable is flagged, read either way", () => {
    expect(fires("const t = process.env.JINT_UNKNOWN_THING;", FILE, RULE)).toBe(true);
    expect(fires('const t = process.env["JINT_UNKNOWN_THING"];', FILE, RULE)).toBe(true);
  });

  test("a destructured read is checked", () => {
    expect(fires("const { JINT_UNKNOWN_THING } = process.env;", FILE, RULE)).toBe(true);
    expect(fires("const { JINT_API_KEY } = process.env;", FILE, RULE)).toBe(false);
  });

  test("an internal variable is allowed", () => {
    expect(fires("const dir = process.env.JINT_UI_DIST;", FILE, RULE)).toBe(false);
  });

  test("the declarations file itself is out of scope", () => {
    expect(
      fires("const t = process.env.JINT_UNKNOWN_THING;", "packages/sdk/src/core/env.ts", RULE),
    ).toBe(false);
  });
});
