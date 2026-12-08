import { describe, expect, test } from "bun:test";
import { fires } from "../probe.ts";

const RULE = "guards(typesafe-types-only)";
const FILE = "packages/sdk/src/probe.ts";

describe("typesafe-types-only", () => {
  test("a value import is flagged", () => {
    expect(fires('import { Client } from "@typesafe-ai/sdk";', FILE, RULE)).toBe(true);
  });

  test("a type-only import passes, in either form", () => {
    expect(fires('import type { Client } from "@typesafe-ai/sdk";', FILE, RULE)).toBe(false);
    expect(fires('import { type Client } from "@typesafe-ai/sdk";', FILE, RULE)).toBe(false);
  });

  test("a dynamic import is flagged", () => {
    expect(fires('const m = await import("@typesafe-ai/sdk");', FILE, RULE)).toBe(true);
  });
});
