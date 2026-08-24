import { describe, it, expect, vi } from "vitest";
import sharp from "sharp";
import {
  ROTATIONS,
  ROTATED_JPEG_QUALITY,
  isRotation,
  rotatedScreenshotName,
  rotateJpeg,
  rotateScreenshot,
  rotateRefusalFromRollback,
  RotateRollback,
  type RotateDb,
  type Rotation,
} from "./screenshot-rotation";
import { SERVABLE_SCREENSHOT_FILENAME } from "./servable-screenshot";

/**
 * A picture whose two sides differ, because a square proves nothing here.
 *
 * Every assertion about a turn is an assertion about which side is which, and a
 * square image reports identical dimensions at every angle, so a test built on
 * one passes with the rotation deleted entirely. This is the single most
 * important line in the file.
 */
async function landscapeJpeg(width = 40, height = 20): Promise<Buffer> {
  return await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 200, g: 30, b: 30 },
    },
  })
    .jpeg()
    .toBuffer();
}

/**
 * A bare thenable, which is the WEAKEST thing this interface promises.
 *
 * Not a claim about drizzle. Measured on the installed 0.45.2, `PgUpdateBase`
 * extends `QueryPromise` and carries `.catch`, `.then` and `.finally`, so the
 * real driver would satisfy a stronger contract than this. The fake is
 * deliberately weaker: the store declares `setRotation` as returning a promise
 * of rows, and code that quietly depends on more than the declared shape works
 * against one caller and breaks against the next. Awaiting is all the interface
 * offers, so awaiting is all the fake gives.
 */
function builderLike<T>(value: T): Promise<T> {
  return {
    then: (resolve: (v: T) => unknown) => Promise.resolve(resolve(value)),
  } as unknown as Promise<T>;
}

function fakeDb(overrides: Partial<RotateDb> = {}): RotateDb {
  return {
    lockReport: vi.fn(async () => [{ id: 1 }]),
    lockFinding: vi.fn(async () => [
      {
        screenshotPath: "/s/report_a/frame_1.jpg",
        screenshotRotation: 0,
        unrotatedScreenshotPath: null,
      },
    ]),
    bumpReport: vi.fn(async () => [{ id: 1 }]),
    setRotation: vi.fn(() => builderLike([{ id: 7 }])),
    ...overrides,
  };
}

function args(over: Record<string, unknown> = {}) {
  return {
    reportId: 1,
    findingId: 7,
    rotation: 90 as Rotation,
    expectedRevision: 3,
    userId: 5,
    readSource: vi.fn(async () => await landscapeJpeg()),
    writeExclusive: vi.fn(async () => true),
    discard: vi.fn(async () => {}),
    withinRoot: vi.fn(async () => true),
    ...over,
  };
}

describe("the angles themselves", () => {
  it("accepts exactly the four quarter turns", () => {
    expect(ROTATIONS).toEqual([0, 90, 180, 270]);
    for (const r of ROTATIONS) expect(isRotation(r)).toBe(true);
    // 360 is the one a "wrap it round" implementation produces, and it would
    // fail the schema's CHECK rather than the validator if it were let through.
    for (const bad of [45, 360, -90, 91, "90", null, undefined, NaN]) {
      expect(isRotation(bad)).toBe(false);
    }
  });
});

describe("the derived name", () => {
  it("carries the angle, so the four never collide", () => {
    const seen = new Set(
      ROTATIONS.map((r) => rotatedScreenshotName("/s/r/frame_3.jpg", r)),
    );
    expect(seen.size).toBe(4);
  });

  it("is deterministic, which is what makes a retry land on the same file", () => {
    expect(rotatedScreenshotName("/s/r/frame_3.jpg", 90)).toBe(
      rotatedScreenshotName("/s/r/frame_3.jpg", 90),
    );
    expect(rotatedScreenshotName("/s/r/frame_3.jpg", 90)).toBe(
      "frame_3_r90.jpg",
    );
  });

  it("is a bare name, never a path, so a caller must choose the directory", () => {
    expect(rotatedScreenshotName("/s/r/frame_3.jpg", 90)).not.toContain("/");
  });

  it("IS SERVABLE, checked against the validator itself rather than a copy of it", () => {
    // THE TEST THAT WAS MISSING, and its absence shipped a broken feature in
    // review: the serve route gates on an allowlist of filename shapes, the
    // turned name was not one of them, and every rotated picture answered 400
    // while the PDF, which reads the path off disk, stayed perfectly correct.
    // A PM would have seen the picture vanish and the contractor would have
    // received the right one.
    //
    // Imported, never restated. The old convention was for a test to write the
    // pattern out again beside whatever it had just produced, and two copies of
    // one rule is how the rule stops applying.
    for (const source of [
      "/s/report_a/frame_3.jpg",
      "/s/report_a/frame_1007.jpg",
      `/s/report_manual_2/photo_${"a1b2c3d4".repeat(4)}.jpg`,
    ]) {
      for (const angle of ROTATIONS) {
        if (angle === 0) continue; // never produces a file
        const name = rotatedScreenshotName(source, angle);
        expect({
          name,
          servable: SERVABLE_SCREENSHOT_FILENAME.test(name),
        }).toEqual({ name, servable: true });
      }
    }
  });

  it("does not widen the validator past what rotation actually writes", () => {
    // The suffix is enumerated, so widening it to any number later is a
    // deliberate act rather than something a regex quietly already allowed.
    for (const name of [
      "frame_3_r45.jpg",
      "frame_3_r0.jpg",
      "frame_3_r360.jpg",
      "frame_3_r90_r90.jpg",
      "../frame_3_r90.jpg",
    ]) {
      expect({
        name,
        servable: SERVABLE_SCREENSHOT_FILENAME.test(name),
      }).toEqual({ name, servable: false });
    }
    // And the two shapes that predate rotation still pass.
    expect(SERVABLE_SCREENSHOT_FILENAME.test("frame_3.jpg")).toBe(true);
    expect(
      SERVABLE_SCREENSHOT_FILENAME.test(`photo_${"a1b2c3d4".repeat(4)}.jpg`),
    ).toBe(true);
  });
});

describe("rotateJpeg", () => {
  it("SWAPS THE SIDES for a quarter turn", async () => {
    const source = await landscapeJpeg(40, 20);
    for (const angle of [90, 270] as const) {
      const turned = await rotateJpeg(source, angle);
      const meta = await sharp(turned).metadata();
      expect({ angle, w: meta.width, h: meta.height }).toEqual({
        angle,
        w: 20,
        h: 40,
      });
    }
  });

  it("keeps the sides for a half turn, which is why 180 needs its own case", async () => {
    const meta = await sharp(
      await rotateJpeg(await landscapeJpeg(40, 20), 180),
    ).metadata();
    expect({ w: meta.width, h: meta.height }).toEqual({ w: 40, h: 20 });
  });

  it("puts the corner where each angle says it should, at ALL THREE angles", async () => {
    // DIMENSIONS CANNOT DO THIS JOB. 90 and 270 both swap the sides, and 180
    // changes neither, so a size-only assertion passes on three separate
    // mutants: turning the wrong way, turning 90 where 270 was asked for, and
    // not turning a half turn at all. Each of those hands the general
    // contractor a picture that is wrong by a quarter or by half, and the
    // module's own docblock names exactly this failure. Only a marked pixel
    // separates them.
    //
    // A red block in the TOP LEFT of a white landscape picture, tracked
    // clockwise: top-left -> top-right -> bottom-right -> bottom-left.
    const marked = await sharp({
      create: {
        width: 40,
        height: 20,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    })
      .composite([
        {
          input: {
            create: {
              width: 8,
              height: 8,
              channels: 3,
              background: { r: 255, g: 0, b: 0 },
            },
          },
          top: 0,
          left: 0,
        },
      ])
      .jpeg({ quality: 100 })
      .toBuffer();

    const cornerOf = async (buf: Buffer) => {
      const { data, info } = await sharp(buf)
        .raw()
        .toBuffer({ resolveWithObject: true });
      const at = (x: number, y: number) => {
        const i = (y * info.width + x) * info.channels;
        return { r: data[i]!, g: data[i + 1]!, b: data[i + 2]! };
      };
      const isRed = (p: { r: number; g: number; b: number }) =>
        p.r > 150 && p.g < 120;
      const inset = 3;
      const corners = {
        topLeft: at(inset, inset),
        topRight: at(info.width - inset, inset),
        bottomRight: at(info.width - inset, info.height - inset),
        bottomLeft: at(inset, info.height - inset),
      };
      const found = Object.entries(corners).filter(([, p]) => isRed(p));
      return found.length === 1 ? found[0]![0] : `ambiguous:${found.length}`;
    };

    expect(await cornerOf(marked)).toBe("topLeft");
    expect(await cornerOf(await rotateJpeg(marked, 90))).toBe("topRight");
    expect(await cornerOf(await rotateJpeg(marked, 180))).toBe("bottomRight");
    expect(await cornerOf(await rotateJpeg(marked, 270))).toBe("bottomLeft");
  });

  it("returns the SAME BUFFER at 0, so an untouched picture is never re-encoded", async () => {
    const source = await landscapeJpeg();
    // Identity, not equality. A re-encode at quality 85 would still compare
    // equal in dimensions and would quietly change the bytes of every picture
    // nobody ever turned.
    expect(await rotateJpeg(source, 0)).toBe(source);
  });

  it("encodes at the project's quality rather than sharp's default of 80", async () => {
    expect(ROTATED_JPEG_QUALITY).toBe(85);
    // NOISE, not a flat colour. A solid block compresses to the same bytes at
    // every quality setting, so the first version of this test compared 406
    // against 406 and would have passed with the constant deleted. Detail is
    // what makes a quality setting observable at all.
    const noise = Buffer.alloc(200 * 100 * 3);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 2654435761) % 256;
    const source = await sharp(noise, {
      raw: { width: 200, height: 100, channels: 3 },
    })
      .jpeg({ quality: 100 })
      .toBuffer();

    const ours = await rotateJpeg(source, 90);
    const atDefault = await sharp(source).rotate(90).jpeg().toBuffer();
    // Higher quality is a bigger file for the same picture. If the constant is
    // dropped and sharp's default takes over, these converge.
    expect(ours.byteLength).toBeGreaterThan(atDefault.byteLength);
  });
});

describe("rotateScreenshot: the order things happen in", () => {
  it("takes the REPORT before the finding", async () => {
    const order: string[] = [];
    const db = fakeDb({
      lockReport: vi.fn(async () => {
        order.push("report");
        return [{ id: 1 }];
      }),
      lockFinding: vi.fn(async () => {
        order.push("finding");
        return [
          {
            screenshotPath: "/s/report_a/frame_1.jpg",
            screenshotRotation: 0,
            unrotatedScreenshotPath: null,
          },
        ];
      }),
    });
    await rotateScreenshot(db, args());
    // Reversed, this deadlocks against an ordinary finding edit arriving at the
    // same instant, and Postgres may abort THIS side after a file was written.
    expect(order).toEqual(["report", "finding"]);
  });

  it("answers a repeat BEFORE looking at the revision", async () => {
    const db = fakeDb({
      lockFinding: vi.fn(async () => [
        {
          screenshotPath: "/s/report_a/frame_1_r90.jpg",
          screenshotRotation: 90,
          unrotatedScreenshotPath: "/s/report_a/frame_1.jpg",
        },
      ]),
    });
    // A stale revision, which every other write in this product refuses.
    const outcome = await rotateScreenshot(
      db,
      args({ rotation: 90, expectedRevision: 1 }),
    );
    expect(outcome).toMatchObject({ ok: true, repeat: true });
    // The whole point: on a jobsite the request lands and the RESPONSE is lost,
    // so the retry carries a revision its own predecessor already moved.
    // Checking the revision first refuses a retry of an operation that worked.
    expect(db.bumpReport).not.toHaveBeenCalled();
    expect(db.setRotation).not.toHaveBeenCalled();
  });

  it("bumps the report BEFORE it writes any file", async () => {
    const order: string[] = [];
    const db = fakeDb({
      bumpReport: vi.fn(async () => {
        order.push("bump");
        return [{ id: 1 }];
      }),
    });
    const a = args({
      writeExclusive: vi.fn(async () => {
        order.push("write");
        return true;
      }),
    });
    await rotateScreenshot(db, a);
    expect(order).toEqual(["bump", "write"]);
  });

  it("refuses a stale revision and writes nothing at all", async () => {
    const db = fakeDb({ bumpReport: vi.fn(async () => []) });
    const a = args();
    const outcome = await rotateScreenshot(db, a);
    expect(outcome).toEqual({ ok: false, kind: "revision_conflict" });
    expect(a.writeExclusive).not.toHaveBeenCalled();
    expect(db.setRotation).not.toHaveBeenCalled();
  });
});

describe("rotateScreenshot: what it stores", () => {
  it("points the finding at the turned file and records where it came from", async () => {
    const db = fakeDb();
    const outcome = await rotateScreenshot(db, args({ rotation: 270 }));
    expect(outcome).toMatchObject({ ok: true, repeat: false });
    expect(db.setRotation).toHaveBeenCalledWith(7, 1, {
      screenshotPath: "/s/report_a/frame_1_r270.jpg",
      screenshotRotation: 270,
      unrotatedScreenshotPath: "/s/report_a/frame_1.jpg",
    });
  });

  it("derives a NEW angle from the ORIGINAL, never from the turned copy", async () => {
    const db = fakeDb({
      lockFinding: vi.fn(async () => [
        {
          screenshotPath: "/s/report_a/frame_1_r90.jpg",
          screenshotRotation: 90,
          unrotatedScreenshotPath: "/s/report_a/frame_1.jpg",
        },
      ]),
    });
    const a = args({ rotation: 180 });
    await rotateScreenshot(db, a);
    // Turning the already-turned file would stack a second re-encode on every
    // step and, worse, would be turned by the wrong amount.
    expect(a.readSource).toHaveBeenCalledWith("/s/report_a/frame_1.jpg");
    expect(db.setRotation).toHaveBeenCalledWith(7, 1, {
      screenshotPath: "/s/report_a/frame_1_r180.jpg",
      screenshotRotation: 180,
      unrotatedScreenshotPath: "/s/report_a/frame_1.jpg",
    });
  });

  it("puts the ORIGINAL FILE back at 0, rather than turning it three more times", async () => {
    const db = fakeDb({
      lockFinding: vi.fn(async () => [
        {
          screenshotPath: "/s/report_a/frame_1_r90.jpg",
          screenshotRotation: 90,
          unrotatedScreenshotPath: "/s/report_a/frame_1.jpg",
        },
      ]),
    });
    const a = args({ rotation: 0 });
    const outcome = await rotateScreenshot(db, a);
    expect(outcome).toMatchObject({
      ok: true,
      newScreenshotPath: "/s/report_a/frame_1.jpg",
    });
    // No encode, so the restored picture is the pipeline's own bytes.
    expect(a.writeExclusive).not.toHaveBeenCalled();
    expect(db.setRotation).toHaveBeenCalledWith(7, 1, {
      screenshotPath: "/s/report_a/frame_1.jpg",
      screenshotRotation: 0,
      unrotatedScreenshotPath: null,
    });
  });

  it("keeps the two rotation columns agreeing, at every angle", async () => {
    for (const rotation of ROTATIONS) {
      const db = fakeDb({
        lockFinding: vi.fn(async () => [
          {
            screenshotPath: "/s/report_a/frame_1_r90.jpg",
            screenshotRotation: 90,
            unrotatedScreenshotPath: "/s/report_a/frame_1.jpg",
          },
        ]),
      });
      if (rotation === 90) continue; // the repeat path, covered above
      await rotateScreenshot(db, args({ rotation }));
      const stored = (db.setRotation as ReturnType<typeof vi.fn>).mock
        .calls[0]![2];
      // The schema carries this as a CHECK, and a row that broke it would
      // surface as a wrapped driver error, which this product renders as a 500.
      expect(
        (stored.screenshotRotation === 0) ===
          (stored.unrotatedScreenshotPath === null),
      ).toBe(true);
    }
  });
});

describe("rotateScreenshot: refusals", () => {
  it("refuses a finding with no picture, rather than bumping for nothing", async () => {
    const db = fakeDb({
      lockFinding: vi.fn(async () => [
        {
          screenshotPath: null,
          screenshotRotation: 0,
          unrotatedScreenshotPath: null,
        },
      ]),
    });
    expect(await rotateScreenshot(db, args())).toEqual({
      ok: false,
      kind: "not_found",
    });
    // Accepting it would rebuild the PDF and re-deliver a byte-identical
    // document to the contractor for a change that could not happen.
    expect(db.bumpReport).not.toHaveBeenCalled();
  });

  it("THROWS rather than returns once the bump has written", async () => {
    const db = fakeDb();
    // `db.transaction` commits when the callback RETURNS and rolls back only
    // when it throws, so a plain return past the first write commits the bump
    // and then reports failure: the PDF rebuilds and the report re-delivers
    // with the picture unchanged.
    await expect(
      rotateScreenshot(db, args({ readSource: vi.fn(async () => null) })),
    ).rejects.toBeInstanceOf(RotateRollback);
  });

  it("discards a file it created when the row update matches nothing", async () => {
    const db = fakeDb({ setRotation: vi.fn(() => builderLike([])) });
    const a = args();
    await expect(rotateScreenshot(db, a)).rejects.toBeInstanceOf(
      RotateRollback,
    );
    expect(a.discard).toHaveBeenCalledWith("/s/report_a/frame_1_r90.jpg");
  });

  it("does NOT discard a file it did not create", async () => {
    const db = fakeDb({ setRotation: vi.fn(() => builderLike([])) });
    // Already there, from an earlier visit to this angle or an attempt that
    // died before committing. Removing it would delete somebody else's work.
    const a = args({ writeExclusive: vi.fn(async () => false) });
    await expect(rotateScreenshot(db, a)).rejects.toBeInstanceOf(
      RotateRollback,
    );
    expect(a.discard).not.toHaveBeenCalled();
  });

  it("refuses a destination outside the screenshots root before writing", async () => {
    const db = fakeDb();
    const a = args({ withinRoot: vi.fn(async () => false) });
    await expect(rotateScreenshot(db, a)).rejects.toBeInstanceOf(
      RotateRollback,
    );
    expect(a.writeExclusive).not.toHaveBeenCalled();
  });

  it("turns an escaped sentinel back into an outcome, and rethrows anything else", () => {
    expect(rotateRefusalFromRollback(new RotateRollback("gone"))).toEqual({
      ok: false,
      kind: "gone",
    });
    const other = new Error("a real failure");
    expect(() => rotateRefusalFromRollback(other)).toThrow(other);
  });
});
