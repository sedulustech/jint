import { describe, expect, test } from "bun:test";
import { fires } from "../probe.ts";

const RULE = "guards(one-package-version)";

describe("one-package-version", () => {
  test("a second reader of package.json is flagged", () => {
    expect(fires('import pkg from "../../package.json";', "packages/cli/src/probe.ts", RULE)).toBe(
      true,
    );
  });

  test("the owner file may read it", () => {
    expect(
      fires('import pkg from "../../package.json";', "packages/sdk/src/core/version.ts", RULE),
    ).toBe(false);
  });

  test("an ordinary import passes", () => {
    expect(
      fires('import { VERSION } from "./version.ts";', "packages/cli/src/probe.ts", RULE),
    ).toBe(false);
  });
});
