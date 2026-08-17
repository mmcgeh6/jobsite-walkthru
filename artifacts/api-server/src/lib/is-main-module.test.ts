/**
 * The guard that decides whether a script that is also a library runs.
 *
 * Its dangerous direction is silence: a false negative means `main()` never
 * runs, the process prints nothing and exits 0, and for `set-password.ts` an
 * operator reads that as a password having been reset. So the symlink case is
 * pinned as behaviour, not left to inspection, because inspection is what
 * passed it three times.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isMainModule } from "./is-main-module";

const here = path.dirname(fileURLToPath(import.meta.url));
const selfPath = path.join(here, "is-main-module.test.ts");

const withTemp = <T>(body: (dir: string) => T): T => {
  const dir = mkdtempSync(path.join(tmpdir(), "is-main-module-"));
  try {
    return body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("isMainModule", () => {
  it("is true when the entry argument names this module", () => {
    expect(isMainModule(import.meta.url, ["node", selfPath])).toBe(true);
  });

  it("is true when the entry argument reaches it through a symlink", () => {
    // Node resolves symlinks deriving `import.meta.url` and leaves the argument
    // exactly as typed, so an unresolved comparison is false here.
    withTemp((dir) => {
      const link = path.join(dir, "lib");
      symlinkSync(here, link, "dir");
      const throughLink = path.join(link, "is-main-module.test.ts");
      expect(throughLink).not.toBe(selfPath);
      expect(isMainModule(import.meta.url, ["node", throughLink])).toBe(true);
    });
  });

  it("is true for a relative entry argument", () => {
    const relative = path.relative(process.cwd(), selfPath);
    expect(path.isAbsolute(relative)).toBe(false);
    expect(isMainModule(import.meta.url, ["node", relative])).toBe(true);
  });

  it("is false when the entry argument is another file", () => {
    // The half that keeps a mere import from resetting a password.
    expect(
      isMainModule(import.meta.url, [
        "node",
        path.join(here, "is-main-module.ts"),
      ]),
    ).toBe(false);
  });

  it("is false when there is no entry argument", () => {
    expect(isMainModule(import.meta.url, ["node"])).toBe(false);
    expect(isMainModule(import.meta.url, ["node", ""])).toBe(false);
  });

  it("is false when the module url is not a file url", () => {
    expect(isMainModule("https://example.test/x.ts", ["node", selfPath])).toBe(
      false,
    );
  });

  it("falls back to the unresolved comparison when a path cannot be resolved", () => {
    // Never to `false`. Deciding not to run is the failure this prevents.
    withTemp((dir) => {
      const gone = path.join(dir, "gone.ts");
      expect(isMainModule(pathToFileURL(gone).href, ["node", gone])).toBe(true);
      expect(
        isMainModule(pathToFileURL(gone).href, [
          "node",
          path.join(dir, "other.ts"),
        ]),
      ).toBe(false);
    });
  });

  it("is false for two different files that both exist", () => {
    withTemp((dir) => {
      const a = path.join(dir, "a.ts");
      const b = path.join(dir, "b.ts");
      writeFileSync(a, "");
      writeFileSync(b, "");
      expect(isMainModule(pathToFileURL(a).href, ["node", b])).toBe(false);
    });
  });
});
