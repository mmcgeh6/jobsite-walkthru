import { describe, expect, it } from "vitest";
import { MulterError } from "multer";
import { isClientFaultError } from "./error-handler";

/** Pins the classification Sentry's shouldHandleError leans on (app.ts): a
 * client-fault error answered 400 must never be captured as a server
 * incident. If a 400 branch is added to errorHandler without updating the
 * predicate, uploads start burning quota again — these tests are the
 * tripwire. */

describe("isClientFaultError", () => {
  it("classifies every MulterError as client fault", () => {
    expect(
      isClientFaultError(new MulterError("LIMIT_FILE_SIZE", "video")),
    ).toBe(true);
    expect(isClientFaultError(new MulterError("LIMIT_UNEXPECTED_FILE"))).toBe(
      true,
    );
  });

  it("classifies the non-video rejection as client fault", () => {
    expect(isClientFaultError(new Error("Only video files are accepted"))).toBe(
      true,
    );
  });

  it("classifies body-parser errors as client fault", () => {
    const err = Object.assign(new Error("bad json"), {
      type: "entity.parse.failed",
    });
    expect(isClientFaultError(err)).toBe(true);
  });

  it("leaves real server errors capturable", () => {
    expect(isClientFaultError(new Error("db exploded"))).toBe(false);
    expect(isClientFaultError(null)).toBe(false);
    expect(isClientFaultError(undefined)).toBe(false);
  });
});
