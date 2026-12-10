import { describe, test, expect } from "bun:test";
import { knownLanguages } from "../grammars/walk.ts";
import { SetupError } from "../types.ts";
import { fileSubject } from "./file.ts";

describe("fileSubject (explicit --file path)", () => {
  test("file with no grammar -> MISSING_GRAMMAR setup error, not silence", async () => {
    const thrown = await fileSubject("tests/fixtures/sample-dir/data.ini").then(
      () => null,
      (e) => e,
    );
    expect(thrown).toBeInstanceOf(SetupError);
    expect(thrown.code).toBe("MISSING_GRAMMAR");
  });

  test("a Makefile (extensionless) -> MISSING_GRAMMAR, detail carries the valid languages", async () => {
    const thrown = await fileSubject("tests/fixtures/sample-dir/Makefile").then(
      () => null,
      (e) => e,
    );
    expect(thrown).toBeInstanceOf(SetupError);
    expect(thrown.code).toBe("MISSING_GRAMMAR");
    expect(thrown.detail).toEqual({ kind: "unknown-language", valid: knownLanguages() });
  });

  test("source file still yields a subject", async () => {
    const subject = await fileSubject("tests/fixtures/sample-dir/good.ts");
    expect(subject.source).toBe("file");
  });
});
