import { describe, it, expect, vi } from "vitest";
import {
  assertRelativePdfPath,
  createFolderLinkResolver,
  deriveFolderPath,
  DEFAULT_FILL_TIMEOUT_MS,
  DEFAULT_TTL_MS,
} from "./dropbox-folder-link";
import { FOLDER_LINK_DEADLINE_MS } from "../routes/reports";
import {
  dropboxRelativePdfPath,
  DropboxFolderMissingError,
  DropboxSyncError,
} from "./dropbox-sync-runner";
import type { DropboxFolderLinkClient } from "./dropbox-sync-runner";

const ROOT = "/TME - Houston Sales Folder/_Site Visits";

/**
 * The two budgets, and the relation between them, ENFORCED rather than
 * remembered.
 *
 * `MIN_JOINABLE_FILL_MS` exists so a late caller never inherits a deadline that
 * was not its own. That argument only holds while the route's budget is shorter
 * than the shared fill's: raise the route's above the fill's and every request
 * fails at the fill timeout instead, which is the same bug reintroduced from the
 * other end. Neither file mentioned the other's number, so nothing stopped that.
 */
describe("the deadline ordering the resolver's design depends on", () => {
  it("keeps the route's budget below the shared fill's", () => {
    expect(FOLDER_LINK_DEADLINE_MS).toBeLessThan(DEFAULT_FILL_TIMEOUT_MS);
  });

  it("gives the route a budget a person could actually wait out", () => {
    // A floor, because `12_000` becoming `1` 502s every folder-link request in
    // production and left every route test green.
    expect(FOLDER_LINK_DEADLINE_MS).toBeGreaterThanOrEqual(5_000);
  });

  it("caches for a window the panel's own staleTime is written against", () => {
    // The panel sets `staleTime` to the same ten minutes. The two numbers live in
    // different workspace packages with nothing keeping them in step, and the
    // comment beside the panel's option claims they match, so the claim is
    // pinned here.
    expect(DEFAULT_TTL_MS).toBe(10 * 60_000);
  });
});

describe("assertRelativePdfPath", () => {
  /**
   * The dangerous shapes. `"report.pdf"` is the one with teeth: with no
   * separator the folder derived from it is the CONFIGURED ROOT, and a shared
   * link on that shares every jobsite folder in the account at once.
   */
  it.each([
    ["", "empty"],
    ["report.pdf", "no separator, so the folder would be the root"],
    ["/willow-4/report-1.pdf", "leading separator"],
    ["willow-4/report-1.pdf/", "trailing separator"],
    ["willow-4/../report-1.pdf", "a dot-dot segment"],
    ["willow-4\\report-1.pdf", "a backslash"],
    ["a/b/c.pdf", "nested deeper than the generator writes"],
    ["willow-4/report-1.txt", "not a pdf"],
    ["Willow-4/report-1.pdf", "an uppercase segment"],
    ["willow 4/report-1.pdf", "a space"],
    ["willow-4/report-1.pdf\n", "a trailing newline"],
  ])("refuses %j (%s)", (relative) => {
    expect(() => assertRelativePdfPath(relative)).toThrow(DropboxSyncError);
  });

  /**
   * THE OTHER DIRECTION, and it is the half that matters more.
   *
   * A pattern tightened past what the generator writes refuses REAL reports,
   * which is a worse failure than admitting a bad one: every delivered report
   * loses its link and nothing says why. Generated through the real function
   * rather than written out, so this test fails if the two ever drift.
   */
  it.each([
    ["a normal jobsite name", "Willow Bend Phase 4"],
    ["an empty name", ""],
    ["a null name", null],
    ["all punctuation, which sanitises to nothing", "!!! @@@ ###"],
    ["non-Latin characters only", "现场检查"],
    ["a 300 character name", "Site ".repeat(60)],
    ["a name with an underscore", "north_yard annex"],
    ["a name that is already a slug", "willow-bend-4"],
  ])("accepts what the generator produces for %s", (_label, name) => {
    const relative = dropboxRelativePdfPath(7, 4, name as string | null);
    expect(() => assertRelativePdfPath(relative)).not.toThrow();
  });
});

describe("deriveFolderPath", () => {
  it("takes the parent of a normal path", () => {
    expect(
      deriveFolderPath(ROOT, "willow-bend-4/willow-bend-report-7.pdf"),
    ).toBe(`${ROOT}/willow-bend-4`);
  });

  it("normalises a root with stray separators", () => {
    expect(deriveFolderPath("/a/b/", "c-1/d-2.pdf")).toBe("/a/b/c-1");
  });

  it("refuses an empty root rather than naming the account top level", () => {
    expect(() => deriveFolderPath("", "c-1/d-2.pdf")).toThrow(DropboxSyncError);
    expect(() => deriveFolderPath("///", "c-1/d-2.pdf")).toThrow(
      DropboxSyncError,
    );
  });

  /**
   * THE DEFENCE, DEMONSTRATED RATHER THAN DESCRIBED.
   *
   * Called directly with an input `assertRelativePdfPath` rejects, because
   * that is the only way to reach this. An earlier design asserted "the folder
   * is below the root" inside the single public function, downstream of the
   * validation, where no accepted input can violate it: the assertion was
   * unreachable, the test measured the validator, and deleting the assertion
   * left everything green.
   *
   * `proofKey` in `dropbox-client.ts` is exported for exactly this reason.
   */
  it("returns the BARE ROOT for a separator-less path, which is why validation runs first", () => {
    expect(deriveFolderPath(ROOT, "report.pdf")).toBe(ROOT);
    // And that value is what a shared link would have covered: every jobsite.
    expect(() => assertRelativePdfPath("report.pdf")).toThrow();
  });

  it("cuts at the LAST separator, not the first", () => {
    // Rejected by the validator, so only reachable here. `indexOf` would answer
    // "/root/a", a folder above the one the report is in.
    expect(deriveFolderPath(ROOT, "a/b/c.pdf")).toBe(`${ROOT}/a/b`);
  });
});

describe("createFolderLinkResolver", () => {
  const RELATIVE = "willow-bend-4/willow-bend-report-7.pdf";
  const FOLDER = `${ROOT}/willow-bend-4`;

  const linkerWith = (
    impl: (folder: string, signal: AbortSignal) => Promise<string>,
  ) => {
    const folderLink = vi.fn(impl);
    const client = { folderLink } as unknown as DropboxFolderLinkClient;
    return { linker: { client, rootFolder: ROOT }, folderLink };
  };

  const live = () => new AbortController().signal;

  it("asks for the derived folder and returns the url", async () => {
    const { linker, folderLink } = linkerWith(async () => "https://dbx/1");
    const r = createFolderLinkResolver();
    await expect(r.folderLinkFor(linker, RELATIVE, live())).resolves.toBe(
      "https://dbx/1",
    );
    expect(folderLink.mock.calls[0][0]).toBe(FOLDER);
  });

  it("refuses a malformed stored path without calling Dropbox at all", async () => {
    const { linker, folderLink } = linkerWith(async () => "https://dbx/x");
    const r = createFolderLinkResolver();
    await expect(r.folderLinkFor(linker, "report.pdf", live())).rejects.toThrow(
      DropboxSyncError,
    );
    // Not merely "it threw": no request was made, so nothing was created.
    expect(folderLink).not.toHaveBeenCalled();
  });

  it("serves a second call from the cache, and asks again after the TTL", async () => {
    let clock = 1_000;
    const { linker, folderLink } = linkerWith(async () => "https://dbx/2");
    const r = createFolderLinkResolver({ now: () => clock, ttlMs: 60_000 });

    await r.folderLinkFor(linker, RELATIVE, live());
    clock += 59_999;
    await r.folderLinkFor(linker, RELATIVE, live());
    expect(folderLink).toHaveBeenCalledTimes(1);

    clock += 2;
    await r.folderLinkFor(linker, RELATIVE, live());
    expect(folderLink).toHaveBeenCalledTimes(2);
  });

  it("collapses concurrent misses into ONE Dropbox call", async () => {
    let release: (v: string) => void = () => {};
    const { linker, folderLink } = linkerWith(
      () => new Promise<string>((res) => (release = res)),
    );
    const r = createFolderLinkResolver();

    const all = Promise.all([
      r.folderLinkFor(linker, RELATIVE, live()),
      r.folderLinkFor(linker, RELATIVE, live()),
      r.folderLinkFor(linker, RELATIVE, live()),
    ]);
    release("https://dbx/3");
    await expect(all).resolves.toEqual([
      "https://dbx/3",
      "https://dbx/3",
      "https://dbx/3",
    ]);
    expect(folderLink).toHaveBeenCalledTimes(1);
  });

  /**
   * THE FILL MUST NOT RUN UNDER A CALLER'S SIGNAL, and an earlier version of
   * this test could not see that.
   *
   * It used a fake that IGNORED the signal it was handed, so the only thing
   * observing caller A's abort was the outer `Promise.race`. Measured: adding
   * `signal.addEventListener("abort", () => own.abort())` next to the fill's own
   * controller reintroduces exactly the bug the test is named after, and all 1204
   * api-server tests stayed green.
   *
   * Two assertions now, because either alone is weak. The fake reacts to its
   * signal, so a shared fill running under A's signal actually dies when A
   * leaves; and the signal identity is checked at the boundary, so the property
   * is pinned even if a future fake stops reacting.
   */
  it("does not let one caller's abort fail another's lookup", async () => {
    let release: (v: string) => void = () => {};
    const { linker, folderLink } = linkerWith(
      (_folder, signal) =>
        new Promise<string>((res, rej) => {
          // REACTS to the signal, which is the whole point: a fill running under
          // the first caller's signal is killed when that caller walks away.
          signal.addEventListener(
            "abort",
            () => rej(new Error("fill aborted")),
            {
              once: true,
            },
          );
          release = res;
        }),
    );
    const r = createFolderLinkResolver();

    const a = new AbortController();
    const first = r.folderLinkFor(linker, RELATIVE, a.signal);
    const second = r.folderLinkFor(linker, RELATIVE, live());
    first.catch(() => {});

    // The fill got its OWN signal, not A's.
    expect(folderLink.mock.calls[0][1]).not.toBe(a.signal);

    a.abort();
    await expect(first).rejects.toBeTruthy();

    // B is untouched and still resolves. Under the mutant this rejects with
    // "fill aborted" instead.
    release("https://dbx/4");
    await expect(second).resolves.toBe("https://dbx/4");
  });

  it("bounds a fill that never settles with its own timer", async () => {
    vi.useFakeTimers();
    try {
      const { linker } = linkerWith(
        (_folder, signal) =>
          new Promise<string>((_res, rej) => {
            signal.addEventListener("abort", () => rej(new Error("aborted")), {
              once: true,
            });
          }),
      );
      const r = createFolderLinkResolver({ fillTimeoutMs: 5_000 });
      const p = r.folderLinkFor(linker, RELATIVE, live());
      p.catch(() => {});
      // Without the timer this promise never settles, and because the in-flight
      // map is keyed by folder it would pin THIS folder for the life of the
      // process, with every later caller joining a promise that never resolves.
      await vi.advanceTimersByTimeAsync(5_001);
      await expect(p).rejects.toThrow(/aborted/);
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * A LATE ARRIVAL DOES NOT INHERIT SOMEBODY ELSE'S NEARLY-DEAD FILL.
   *
   * Without the joinability window, caller A starts a fill, walks away, and
   * caller B arriving near the end of it is failed almost immediately by a
   * deadline that was never theirs, despite having a full budget of its own.
   * Same class of bug as sharing a caller's AbortSignal, reached from the other
   * end.
   */
  it("starts its own fill rather than joining one that is about to expire", async () => {
    let clock = 0;
    let opened = 0;
    const { linker, folderLink } = linkerWith(() => {
      opened += 1;
      // Never settles on its own, so only a deadline can end it.
      return new Promise<string>(() => {});
    });
    const r = createFolderLinkResolver({
      now: () => clock,
      fillTimeoutMs: 20_000,
    });

    const first = r.folderLinkFor(linker, RELATIVE, live());
    first.catch(() => {});
    expect(opened).toBe(1);

    // Comfortably inside the window: joins, no second call.
    clock = 5_000;
    const joiner = r.folderLinkFor(linker, RELATIVE, live());
    joiner.catch(() => {});
    expect(opened).toBe(1);

    // 1s of life left, under the 3s floor: gets its own.
    clock = 19_000;
    const late = r.folderLinkFor(linker, RELATIVE, live());
    late.catch(() => {});
    expect(opened).toBe(2);
    expect(folderLink).toHaveBeenCalledTimes(2);
  });

  /**
   * The compare-before-delete half of the same change.
   *
   * The older fill has to FAIL for this to be observable, and that is the point
   * rather than a convenience: a fill that SUCCEEDS populates the cache, so a
   * later caller is legitimately served the cached value and nothing about the
   * in-flight map is visible. A first version of this test used a successful
   * first fill and asserted the wrong thing for that exact reason.
   *
   * With the guard, the failing older fill leaves the late arrival's entry
   * alone and a third caller joins it. Without it, the older fill's cleanup
   * evicts an entry it does not own, so a live fill is left that nobody can
   * join and every further caller opens another.
   */
  it("does not evict a newer fill when an older one settles", async () => {
    let clock = 0;
    let opened = 0;
    const settlers: Array<{
      ok: (v: string) => void;
      fail: (e: Error) => void;
    }> = [];
    const { linker } = linkerWith(() => {
      opened += 1;
      return new Promise<string>((ok, fail) => settlers.push({ ok, fail }));
    });
    const r = createFolderLinkResolver({
      now: () => clock,
      fillTimeoutMs: 20_000,
    });

    const first = r.folderLinkFor(linker, RELATIVE, live());
    first.catch(() => {});
    clock = 19_000;
    const late = r.folderLinkFor(linker, RELATIVE, live());
    late.catch(() => {});
    expect(opened).toBe(2);

    // The OLDER fill fails, so nothing is cached and only the in-flight map can
    // answer the next caller.
    settlers[0].fail(new Error("the abandoned one gave up"));
    await expect(first).rejects.toThrow(/abandoned one/);

    // A caller arriving now joins the late fill rather than opening a third.
    clock = 19_500;
    const third = r.folderLinkFor(linker, RELATIVE, live());
    third.catch(() => {});
    expect(opened).toBe(2);

    settlers[1].ok("https://dbx/new");
    await expect(third).resolves.toBe("https://dbx/new");
    await expect(late).resolves.toBe("https://dbx/new");
  });

  /**
   * A FAILURE IS REMEMBERED, and that is the guard that stops a cosmetic feature
   * fault becoming a delivery outage.
   *
   * These two tests used to assert the opposite, that a failure is never cached
   * and the next call retries immediately. That was the hole: a folder stuck in a
   * permanently-refused state, an editor link, a renamed folder, a revoked scope,
   * was re-asked on every panel mount and every press of a Retry button wired
   * straight to `refetch()`, against the one Dropbox rate-limit bucket report
   * delivery spends. Enough of that and the sweeper reads the resulting 429 as a
   * transient failure and doubles its backoff toward the thirty minute ceiling,
   * so the client's documents stop arriving.
   */
  it("serves a remembered failure without asking Dropbox again", async () => {
    let clock = 0;
    const { linker, folderLink } = linkerWith(async () => {
      throw new Error("dropbox said no");
    });
    const r = createFolderLinkResolver({
      now: () => clock,
      failureTtlMs: 30_000,
    });

    await expect(r.folderLinkFor(linker, RELATIVE, live())).rejects.toThrow(
      /dropbox said no/,
    );
    clock = 29_999;
    // Same error, and NO second request.
    await expect(r.folderLinkFor(linker, RELATIVE, live())).rejects.toThrow(
      /dropbox said no/,
    );
    expect(folderLink).toHaveBeenCalledTimes(1);
  });

  it("hands back a missing folder as the same TYPE from the cache", async () => {
    // The route reads this failure with `instanceof`, and the second caller
    // gets it from the cache rather than from Dropbox. Anything that wrapped or
    // re-created the error on the way out of the cache would answer 502 with a
    // Retry on the second mount and 409 on the first, for one folder, with
    // nothing on screen connecting the two.
    let clock = 0;
    const { linker, folderLink } = linkerWith(async () => {
      throw new DropboxFolderMissingError("gone from Dropbox");
    });
    const r = createFolderLinkResolver({
      now: () => clock,
      failureTtlMs: 30_000,
    });

    await expect(
      r.folderLinkFor(linker, RELATIVE, live()),
    ).rejects.toBeInstanceOf(DropboxFolderMissingError);
    clock = 29_999;
    await expect(
      r.folderLinkFor(linker, RELATIVE, live()),
    ).rejects.toBeInstanceOf(DropboxFolderMissingError);
    expect(folderLink).toHaveBeenCalledTimes(1);
  });

  it("tries again once the failure window is over", async () => {
    let clock = 0;
    let attempt = 0;
    const { linker, folderLink } = linkerWith(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("dropbox said no");
      return "https://dbx/recovered";
    });
    const r = createFolderLinkResolver({
      now: () => clock,
      failureTtlMs: 30_000,
    });

    await expect(r.folderLinkFor(linker, RELATIVE, live())).rejects.toThrow();
    clock = 30_001;
    // Short enough that a person fixing the sharing settings in the Dropbox UI
    // sees the effect in well under a minute.
    await expect(r.folderLinkFor(linker, RELATIVE, live())).resolves.toBe(
      "https://dbx/recovered",
    );
    expect(folderLink).toHaveBeenCalledTimes(2);
  });

  it("honours a 429's own Retry-After as the window", async () => {
    let clock = 0;
    const { linker, folderLink } = linkerWith(async () => {
      const err = new Error("Dropbox 429: too_many_requests") as Error & {
        retryAfterMs?: number;
      };
      // What `classifyDropboxFailure` computes for a 429 and this used to throw
      // away before re-asking immediately, which is the one thing guaranteed not
      // to help: a rate-limited request still counts against the limit.
      err.retryAfterMs = 300_000;
      throw err;
    });
    const r = createFolderLinkResolver({
      now: () => clock,
      failureTtlMs: 30_000,
    });

    await expect(r.folderLinkFor(linker, RELATIVE, live())).rejects.toThrow();
    // Past the default window, nowhere near Dropbox's.
    clock = 60_000;
    await expect(r.folderLinkFor(linker, RELATIVE, live())).rejects.toThrow();
    expect(folderLink).toHaveBeenCalledTimes(1);

    clock = 300_001;
    await expect(r.folderLinkFor(linker, RELATIVE, live())).rejects.toThrow();
    expect(folderLink).toHaveBeenCalledTimes(2);
  });

  it("does not let a remembered failure outlive a later success", async () => {
    let clock = 0;
    let attempt = 0;
    const { linker } = linkerWith(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("transient");
      return "https://dbx/ok-now";
    });
    const r = createFolderLinkResolver({
      now: () => clock,
      failureTtlMs: 10,
      ttlMs: 60_000,
    });
    await expect(r.folderLinkFor(linker, RELATIVE, live())).rejects.toThrow();
    clock = 11;
    await expect(r.folderLinkFor(linker, RELATIVE, live())).resolves.toBe(
      "https://dbx/ok-now",
    );
    // And the success is what answers from then on, rather than the stale
    // failure entry being consulted first.
    clock = 12;
    await expect(r.folderLinkFor(linker, RELATIVE, live())).resolves.toBe(
      "https://dbx/ok-now",
    );
  });

  /**
   * A STRUCTURAL test, and it is worth being honest about what it does and does
   * not prove.
   *
   * It was written to prove that a `shared.catch(() => {})` was needed, copying
   * the one on the client's token refresh. Mutation testing showed otherwise:
   * deleting that line left this test and all the others green, because
   * `Promise.race` subscribes to the shared promise and every promise the
   * resolver stores is raced by the caller that created it. The line was removed
   * as dead code.
   *
   * The test stays because the property is real and worth protecting: if a
   * future change stores a promise that no caller races, an aborted-then-failed
   * lookup becomes an unhandled rejection, and with no `SENTRY_DSN` node's
   * default handler ends the API process. It guards the shape, not a line.
   */
  it("leaves no unhandled rejection when the only caller aborts before the fill fails", async () => {
    const seen: unknown[] = [];
    const onUnhandled = (reason: unknown) => seen.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let fail: (e: Error) => void = () => {};
      const { linker } = linkerWith(
        () => new Promise<string>((_res, rej) => (fail = rej)),
      );
      const r = createFolderLinkResolver();

      const a = new AbortController();
      const only = r.folderLinkFor(linker, RELATIVE, a.signal);
      only.catch(() => {});
      a.abort();
      await expect(only).rejects.toBeTruthy();

      fail(new Error("dropbox failed after everyone left"));
      // Two macrotask turns: node reports an unhandled rejection at the end of
      // the turn in which it became unhandled.
      await new Promise((res) => setTimeout(res, 0));
      await new Promise((res) => setTimeout(res, 0));
      expect(seen).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  /**
   * An identical path string names DIFFERENT folders in the two halves of a
   * team account, so a cache shared across clients could hand a PM a link into
   * the wrong namespace. Binding the cache to the client instance is what makes
   * the namespace implicit.
   */
  it("does not share cache entries between two clients", async () => {
    const one = linkerWith(async () => "https://dbx/team");
    const two = linkerWith(async () => "https://dbx/personal");
    const r = createFolderLinkResolver();

    await expect(r.folderLinkFor(one.linker, RELATIVE, live())).resolves.toBe(
      "https://dbx/team",
    );
    await expect(r.folderLinkFor(two.linker, RELATIVE, live())).resolves.toBe(
      "https://dbx/personal",
    );
    expect(one.folderLink).toHaveBeenCalledTimes(1);
    expect(two.folderLink).toHaveBeenCalledTimes(1);
  });

  it("evicts the oldest entry past the cap", async () => {
    const calls: string[] = [];
    const { linker } = linkerWith(async (folder) => {
      calls.push(folder);
      return `https://dbx${folder}`;
    });
    const r = createFolderLinkResolver({ maxEntries: 2 });
    const rel = (n: number) => `job-${n}/job-report-${n}.pdf`;

    await r.folderLinkFor(linker, rel(1), live());
    await r.folderLinkFor(linker, rel(2), live());
    await r.folderLinkFor(linker, rel(3), live());
    // job-1 was evicted, so asking again costs another call.
    await r.folderLinkFor(linker, rel(1), live());
    expect(calls.filter((c) => c.endsWith("job-1"))).toHaveLength(2);
    // job-3 is still cached.
    await r.folderLinkFor(linker, rel(3), live());
    expect(calls.filter((c) => c.endsWith("job-3"))).toHaveLength(1);
  });

  it("rejects immediately for a signal that is already aborted", async () => {
    const { linker } = linkerWith(async () => "https://dbx/6");
    const r = createFolderLinkResolver();
    const a = new AbortController();
    a.abort();
    await expect(
      r.folderLinkFor(linker, RELATIVE, a.signal),
    ).rejects.toBeTruthy();
  });
});
