import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { buildWalkthroughFormData } from "./upload-walkthrough";

/**
 * The walkthrough upload is the one request that does not go through the
 * generated client, so it is the one request that can drift from the contract
 * with nothing red.
 *
 * `openapi.yaml` is regenerated into `api.ts` on every spec change, and a spec
 * bump that renames a multipart field, or adds one, moves the generated
 * function and leaves the hand-written uploader behind. Nothing about that is a
 * type error: both sides compile, the suite stays green, and the failure is a
 * 400 on a jobsite after a project manager has spent four minutes uploading.
 */

const SRC = path.resolve(process.cwd(), "src");
const GENERATED = path.resolve(
  process.cwd(),
  "../../lib/api-client-react/src/generated/api.ts",
);

function readSourceFiles(dir: string): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...readSourceFiles(full));
      continue;
    }
    if (!/\.tsx?$/.test(entry)) continue;
    out.push({ file: full, text: readFileSync(full, "utf8") });
  }
  return out;
}

describe("the uploader matches the generated client", () => {
  const generated = readFileSync(GENERATED, "utf8");

  it("reads the generated source it claims to read", () => {
    // Positive control. Without it every assertion below passes vacuously the
    // day this path stops resolving, which is exactly what a codegen layout
    // change would do.
    expect(generated).toContain("export const generateReport");
    expect(generated).toContain("getGenerateReportUrl");
  });

  it("appends exactly the fields the generated function appends", () => {
    // Pulled out of the generated body rather than out of a list somebody
    // remembered to update. The generator writes them with backticks.
    // BOTH ends asserted. A missing end marker makes `indexOf` return -1 and
    // `slice(start, -1)` runs to the end of the module, so the extraction would
    // quietly widen to every `formData.append` in the file rather than fail.
    const start = generated.indexOf("export const generateReport");
    const end = generated.indexOf(
      "export const getGenerateReportMutationOptions",
    );
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = generated.slice(start, end);
    const generatedFields = [
      ...body.matchAll(/formData\.append\(`([a-z_]+)`/g),
    ].map((m) => m[1]);
    expect(generatedFields.length).toBeGreaterThan(0);

    // Both project selectors, because the generated function can emit either.
    // EVERY optional field is supplied, deliberately. Each one is appended
    // conditionally, so a fixture that omits one compares our short list
    // against the generator's full list and fails for the wrong reason, or
    // worse, passes while a field we never send goes unnoticed.
    const ours = buildWalkthroughFormData({
      video: new File([new Uint8Array(1)], "w.mov", { type: "video/mp4" }),
      projectId: 1,
      newProjectName: "x",
      idempotencyKey: "k",
    });
    expect([...new Set(ours.keys())].sort()).toEqual(
      [...new Set(generatedFields)].sort(),
    );
  });

  it("appends each field once, which a set comparison cannot see", () => {
    // The server rejects a repeated multipart field with a 400, so the
    // multiplicity is part of the contract and not a detail.
    const form = buildWalkthroughFormData({
      video: new File([new Uint8Array(1)], "w.mov", { type: "video/mp4" }),
      projectId: 1,
      idempotencyKey: "k",
    });
    const counts = [...form.keys()].reduce<Record<string, number>>(
      (acc, key) => ({ ...acc, [key]: (acc[key] ?? 0) + 1 }),
      {},
    );
    expect(counts).toEqual({ video: 1, project_id: 1, idempotency_key: 1 });
  });
});

describe("nothing else uploads a walkthrough", () => {
  const files = readSourceFiles(SRC);

  it("scans a real tree", () => {
    // Positive control for the scan itself: a rule that reads zero files
    // reports a clean pass for ever.
    expect(files.length).toBeGreaterThan(50);
    expect(files.some((f) => f.file.endsWith("upload-walkthrough.ts"))).toBe(
      true,
    );
  });

  it("does not use the generated upload hook anywhere", () => {
    // It is still generated and still exported, so it still compiles and still
    // works, and it has no progress, no stop and no failure panel. A second
    // call site reaching for it would be an invisible bypass of everything
    // this card added.
    const offenders = files.filter(
      (f) =>
        !f.file.endsWith("upload-walkthrough-contract.test.ts") &&
        // Both the CALL and the IMPORT. The import is the earlier signal and
        // the one a reviewer sees first in a diff; catching only the call lets
        // the dependency land in a file and wait.
        (/\b(useGenerateReport|generateReport)\s*[(,)]/.test(f.text) ||
          /import[^;]*\b(useGenerateReport|generateReport)\b[^;]*from/s.test(
            f.text,
          )),
    );
    expect(offenders.map((f) => path.relative(SRC, f.file))).toEqual([]);
  });

  it("leaves the base URL and auth-token hooks uncalled", () => {
    // `customFetch` routes through `applyBaseUrl` and an optional bearer-token
    // getter; the uploader calls `getGenerateReportUrl()` directly and sets no
    // Authorization header. Today both hooks are unused, so the two transports
    // agree. The day either gains a caller they stop agreeing, silently, and
    // this is the line that says so.
    const offenders = files.filter(
      (f) =>
        !f.file.endsWith("upload-walkthrough-contract.test.ts") &&
        /\b(setBaseUrl|setAuthTokenGetter)\s*\(/.test(f.text),
    );
    expect(offenders.map((f) => path.relative(SRC, f.file))).toEqual([]);
  });
});
