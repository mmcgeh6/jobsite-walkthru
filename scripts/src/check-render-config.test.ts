import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse, parseDocument } from "yaml";
import type { Blueprint, Violation } from "./check-render-config.js";
import {
  LITERAL_VALUE_FIELDS,
  POSTGRES_MAJOR_VERSIONS,
  REPO_OWNED_VALUES,
  RENDER_YAML_PATH,
  checkAmbiguousScalars,
  checkCatchAllLast,
  checkDanglingRefs,
  checkDeployTrigger,
  checkImmutableFields,
  checkRenderConfig,
  checkShape,
  checkUnownedValues,
  safeEcho,
} from "./check-render-config.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const realYaml = readFileSync(path.join(repoRoot, RENDER_YAML_PATH), "utf8");

/**
 * Every check is asserted in BOTH directions on purpose. A test that only
 * proves "the bad input is rejected" passes just as well when the function has
 * been gutted to return everything, and one that only proves "the good input is
 * accepted" passes when it has been gutted to return nothing. One of each is
 * what pins the behaviour down, and a mutation run over this file is what
 * proved the pairing actually holds.
 */

const service = (envVars: unknown[]): Blueprint => ({
  services: [{ name: "api", autoDeployTrigger: "off", envVars }],
});

describe("the committed render.yaml", () => {
  it("passes every check", () => {
    expect(checkRenderConfig(realYaml)).toEqual([]);
  });

  /**
   * The gate is only worth its runtime if a variable added later is covered by
   * default. This asserts the classification is total: every variable in the
   * real file is either owned by this repo, or explicitly not ours, or resolved
   * elsewhere. A new variable that is none of those fails here as well as in
   * checkUnownedValues, which is the point.
   *
   * Modelled on validate-query.test.ts, which asserts its coerced-key list has
   * not drifted from the schema it is supposed to describe.
   */
  it("classifies every environment variable it declares", () => {
    const doc = parse(realYaml) as {
      services?: { envVars?: Record<string, unknown>[] }[];
    };
    const services = doc.services ?? [];
    expect(services.length).toBeGreaterThan(0);

    const seen: string[] = [];
    for (const svc of services) {
      for (const envVar of svc.envVars ?? []) {
        const key = String(envVar.key);
        seen.push(key);
        const classified =
          REPO_OWNED_VALUES.has(key) ||
          envVar.sync === false ||
          "fromDatabase" in envVar;
        expect(classified, `${key} is unclassified`).toBe(true);
      }
    }

    // The loop above is vacuously true over an empty list, and an empty list is
    // exactly what a broken parse or a renamed key produces.
    expect(seen).toContain("DATABASE_URL");
    expect(seen).toContain("GEMINI_API_KEY");
    expect(seen.length).toBeGreaterThanOrEqual(15);
  });

  it("carries a literal only on keys this repository owns", () => {
    const doc = parse(realYaml) as {
      services?: { envVars?: Record<string, unknown>[] }[];
    };
    const withLiterals = (doc.services ?? [])
      .flatMap((s) => s.envVars ?? [])
      .filter((e) => LITERAL_VALUE_FIELDS.some((f) => f in e))
      .map((e) => String(e.key));

    expect(withLiterals.length).toBeGreaterThan(0);
    for (const key of withLiterals) {
      expect(REPO_OWNED_VALUES.has(key), `${key} carries a literal`).toBe(true);
    }
  });

  it("declares the postgres version as a quoted string", () => {
    const doc = parse(realYaml) as {
      databases?: { postgresMajorVersion?: unknown }[];
    };
    const versions = (doc.databases ?? []).map((d) => d.postgresMajorVersion);
    expect(versions.length).toBeGreaterThan(0);
    for (const v of versions) {
      // An unquoted 18 parses to the number 18 and Render's schema wants "18".
      expect(typeof v).toBe("string");
      expect(POSTGRES_MAJOR_VERSIONS.has(v as string)).toBe(true);
    }
  });
});

describe("safeEcho", () => {
  /**
   * This is what makes "never prints a secret" a property of the program rather
   * than of each message someone remembers to write carefully.
   */
  it("reduces an unrecognised string to its type", () => {
    expect(safeEcho("sk-live-SENTINEL-9f3a")).toBe("a string");
  });

  it("passes through only the fixed safe set", () => {
    expect(safeEcho("off")).toBe('"off"');
    expect(safeEcho("commit")).toBe('"commit"');
  });

  it("reduces structures rather than serialising them", () => {
    expect(safeEcho({ token: "SENTINEL-9f3a" })).toBe("a mapping");
    expect(safeEcho(["SENTINEL-9f3a"])).toBe("a list");
    expect(safeEcho(42)).toBe("a number");
  });
});

describe("checkShape", () => {
  it("accepts the shape the other checks assume", () => {
    expect(
      checkShape({ services: [{ name: "api" }], databases: [{ name: "db" }] }),
    ).toEqual([]);
  });

  /**
   * The failure this exists for. The first version of this module coerced any
   * unexpected shape to an empty array, so `services` written as a mapping made
   * every other check find nothing and report green: the gate reproducing the
   * exact defect it was built to catch.
   */
  it("rejects services written as a mapping instead of a list", () => {
    const found = checkShape({ services: { name: "api" } });
    expect(found).toHaveLength(1);
    expect(found[0]!.check).toBe("shape");
    expect(found[0]!.message).toContain("a mapping");
  });

  it("rejects a service entry that is not a mapping", () => {
    expect(checkShape({ services: ["api"] })).toHaveLength(1);
  });

  it("rejects envVars written as a mapping", () => {
    const found = checkShape({
      services: [{ name: "api", envVars: { KEY: "v" } }],
    });
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("api.envVars");
  });

  it("does not describe a missing optional key as malformed", () => {
    expect(checkShape({ services: [{ name: "api" }] })).toEqual([]);
  });

  it("never prints the offending content", () => {
    const found = checkShape({ services: { name: "SENTINEL-9f3a" } });
    expect(found[0]!.message).toContain("services");
    expect(found[0]!.message).not.toContain("SENTINEL-9f3a");
  });
});

describe("checkCatchAllLast", () => {
  const routes = (...sources: string[]) => [
    {
      name: "web",
      routes: sources.map((source) => ({
        type: "rewrite",
        source,
        destination: "/x",
      })),
    },
  ];

  it("accepts the catch-all in last position", () => {
    expect(checkCatchAllLast(routes("/api/*", "/*"))).toEqual([]);
  });

  it("rejects the catch-all above a more specific route", () => {
    const found = checkCatchAllLast(routes("/*", "/api/*"));
    expect(found).toHaveLength(1);
    expect(found[0]!.check).toBe("catch-all-last");
    // The message has to name what gets shadowed: that is the actionable part.
    expect(found[0]!.message).toContain("/api/*");
  });

  it("rejects a catch-all buried in the middle", () => {
    expect(checkCatchAllLast(routes("/a/*", "/*", "/api/*"))).toHaveLength(1);
  });

  it("ignores a service with no routes", () => {
    expect(checkCatchAllLast([{ name: "api" }])).toEqual([]);
  });
});

describe("checkUnownedValues", () => {
  it("accepts a value on a key this repo owns", () => {
    expect(
      checkUnownedValues(service([{ key: "NODE_ENV", value: "production" }])),
    ).toEqual([]);
  });

  it("rejects a value on a key this repo does not own", () => {
    const found = checkUnownedValues(
      service([{ key: "GEMINI_API_KEY", value: "sk-live-abcd" }]),
    );
    expect(found).toHaveLength(1);
    expect(found[0]!.check).toBe("unowned-value");
    expect(found[0]!.message).toContain("GEMINI_API_KEY");
  });

  /**
   * The bypass a cross-model review found in the first version. `sync: false`
   * looks like the value is safely in the dashboard, and `previewValue` commits
   * it anyway. Checking `value` alone left this door open.
   */
  it("rejects a secret smuggled in through previewValue", () => {
    const found = checkUnownedValues(
      service([
        { key: "GEMINI_API_KEY", sync: false, previewValue: "sk-live-abcd" },
      ]),
    );
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("previewValue");
  });

  it("rejects a literal inside a top-level envVarGroup", () => {
    const found = checkUnownedValues({
      envVarGroups: [
        { name: "shared", envVars: [{ key: "SOME_TOKEN", value: "abcd" }] },
      ],
    });
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("shared");
  });

  it("does not echo the offending value back into its own message", () => {
    const found = checkUnownedValues(
      service([{ key: "DROPBOX_APP_SECRET", value: "SENTINEL-9f3a-secret" }]),
    );
    // Positive first, so this cannot pass against an empty string.
    expect(found[0]!.message).toContain("DROPBOX_APP_SECRET");
    expect(found[0]!.message).not.toContain("SENTINEL-9f3a-secret");
  });

  it("accepts a key that declares the value is not ours", () => {
    expect(
      checkUnownedValues(service([{ key: "GEMINI_API_KEY", sync: false }])),
    ).toEqual([]);
  });

  it.each(["fromDatabase", "fromService", "fromGroup", "generateValue"])(
    "accepts a key whose value comes from %s",
    (source) => {
      expect(
        checkUnownedValues(service([{ key: "SOMETHING", [source]: {} }])),
      ).toEqual([]);
    },
  );

  it("rejects a key with nothing behind it at all", () => {
    const found = checkUnownedValues(service([{ key: "ORPHAN" }]));
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("empty value");
  });

  it("treats sync: true as unowned rather than as a declaration", () => {
    // `sync: true` is a different statement from `sync: false`, and reading it
    // as one would let a real variable through with nothing behind it.
    expect(
      checkUnownedValues(service([{ key: "ORPHAN", sync: true }])),
    ).toHaveLength(1);
  });

  it("rejects a literal on an entry with no key at all", () => {
    // No key means it cannot be in the allowlist, so it must not be waved
    // through by a lookup that quietly succeeds on undefined.
    expect(checkUnownedValues(service([{ value: "abcd" }]))).toHaveLength(1);
  });
});

describe("checkDeployTrigger", () => {
  it("accepts a service that turns the trigger off", () => {
    expect(
      checkDeployTrigger([{ name: "api", autoDeployTrigger: "off" }]),
    ).toEqual([]);
  });

  it("rejects a service that declares no trigger", () => {
    const found = checkDeployTrigger([{ name: "api" }]);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("autoDeployTrigger");
  });

  it("rejects a trigger that hands the decision back to Render", () => {
    expect(
      checkDeployTrigger([{ name: "api", autoDeployTrigger: "commit" }]),
    ).toHaveLength(1);
  });

  it("rejects the boolean a YAML 1.1 parser would produce from bare off", () => {
    expect(
      checkDeployTrigger([{ name: "api", autoDeployTrigger: false }]),
    ).toHaveLength(1);
  });

  it("does not echo an unrecognised trigger value", () => {
    const found = checkDeployTrigger([
      { name: "api", autoDeployTrigger: "SENTINEL-9f3a" },
    ]);
    expect(found[0]!.message).toContain("autoDeployTrigger");
    expect(found[0]!.message).not.toContain("SENTINEL-9f3a");
  });
});

describe("checkAmbiguousScalars", () => {
  it("accepts a quoted off", () => {
    expect(checkAmbiguousScalars('autoDeployTrigger: "off"\n')).toEqual([]);
  });

  it("rejects a bare off", () => {
    const found = checkAmbiguousScalars("autoDeployTrigger: off\n");
    expect(found).toHaveLength(1);
    expect(found[0]!.check).toBe("ambiguous-scalar");
  });

  it.each(["on", "yes", "no", "OFF", "Yes"])(
    "rejects the bare scalar %s",
    (scalar) => {
      expect(checkAmbiguousScalars(`someKey: ${scalar}\n`)).toHaveLength(1);
    },
  );

  it("rejects a bare scalar that carries a trailing comment", () => {
    expect(
      checkAmbiguousScalars("autoDeployTrigger: off # ordered elsewhere\n"),
    ).toHaveLength(1);
  });

  /**
   * The three cases a line-oriented regex got wrong. The first two are
   * false negatives, which is the dangerous direction.
   */
  it("rejects a bare scalar under a quoted key", () => {
    expect(checkAmbiguousScalars('"autoDeployTrigger": off\n')).toHaveLength(1);
  });

  it("rejects a bare scalar inside a flow mapping", () => {
    expect(
      checkAmbiguousScalars("a: { autoDeployTrigger: off }\n"),
    ).toHaveLength(1);
  });

  it("rejects a bare scalar in a sequence entry mapping", () => {
    expect(
      checkAmbiguousScalars("services:\n  - autoDeployTrigger: off\n"),
    ).toHaveLength(1);
  });

  it("leaves the same words alone inside a block scalar", () => {
    // Block scalar content is string data, not a YAML scalar assignment, so
    // flagging it is a false positive that gets the gate switched off.
    expect(
      checkAmbiguousScalars("buildCommand: |\n  echo autoDeployTrigger: off\n"),
    ).toEqual([]);
  });

  it("leaves the same words alone inside a quoted string", () => {
    expect(
      checkAmbiguousScalars('note: "a value of off is ambiguous"\n'),
    ).toEqual([]);
  });

  it("leaves the words alone in a comment", () => {
    expect(checkAmbiguousScalars("# autoDeployTrigger: off\na: 1\n")).toEqual(
      [],
    );
  });

  it("leaves true and false alone", () => {
    // These mean the same thing in both YAML versions, so flagging them would
    // be noise, and noise is what gets a gate switched off.
    expect(checkAmbiguousScalars("autoDeploy: false\n")).toEqual([]);
  });

  it("reports the line number so the message is actionable", () => {
    const found = checkAmbiguousScalars("a: 1\nb: 2\nsomeKey: off\n");
    expect(found[0]!.message).toContain("line 3");
  });

  it("names the key rather than only the value", () => {
    expect(checkAmbiguousScalars("someKey: off\n")[0]!.message).toContain(
      "someKey",
    );
  });
});

describe("checkDanglingRefs", () => {
  const withRef = (target: unknown): Blueprint => ({
    services: [
      {
        name: "api",
        envVars: [
          {
            key: "DATABASE_URL",
            fromDatabase: { name: target, property: "connectionString" },
          },
        ],
      },
    ],
  });

  it("accepts a reference to a declared database", () => {
    expect(
      checkDanglingRefs({ ...withRef("db"), databases: [{ name: "db" }] }),
    ).toEqual([]);
  });

  it("rejects a reference to a database that is not declared", () => {
    const found = checkDanglingRefs({
      ...withRef("typo-db"),
      databases: [{ name: "db" }],
    });
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("typo-db");
  });

  it("rejects a reference when no database is declared at all", () => {
    expect(checkDanglingRefs(withRef("db"))).toHaveLength(1);
  });

  it("does not echo a target that is not a plausible resource name", () => {
    const found = checkDanglingRefs(withRef("SENTINEL 9f3a/../secret"));
    expect(found[0]!.message).toContain("DATABASE_URL");
    expect(found[0]!.message).not.toContain("SENTINEL 9f3a");
  });
});

describe("checkImmutableFields", () => {
  it("accepts a database that declares its major version as a string", () => {
    expect(
      checkImmutableFields([{ name: "db", postgresMajorVersion: "18" }]),
    ).toEqual([]);
  });

  it("rejects a database that leaves the major version to a default", () => {
    const found = checkImmutableFields([{ name: "db" }]);
    expect(found).toHaveLength(1);
    expect(found[0]!.check).toBe("immutable-field");
  });

  it("rejects the number an unquoted 18 parses to", () => {
    // Render's schema declares this a string. The number looks correct in the
    // file and is the mistake this check was added for.
    const found = checkImmutableFields([
      { name: "db", postgresMajorVersion: 18 },
    ]);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("STRING");
  });

  it("rejects a version outside the supported set", () => {
    expect(
      checkImmutableFields([{ name: "db", postgresMajorVersion: "9" }]),
    ).toHaveLength(1);
  });
});

/**
 * This fixture carries one instance of EVERY check on purpose, so that
 * unwiring any single check from checkRenderConfig turns this red.
 *
 * It is not decoration. A mutation run proved it: with the fixture carrying no
 * ambiguous scalar, deleting `...checkAmbiguousScalars(text)` left the whole
 * suite green, because the direct tests for that function still passed and
 * nothing exercised the HANDOFF to it. Every check needs a reason to appear.
 */
const EVERY_PROBLEM = [
  "services:",
  "  - name: web",
  "    autoDeployTrigger: commit", // deploy-trigger
  "    envVars:",
  "      - key: SOME_TOKEN",
  "        value: leaked", // unowned-value
  "    routes:",
  "      - source: /*", // catch-all-last
  "        type: rewrite",
  "        destination: /index.html",
  "      - source: /api/*",
  "        type: rewrite",
  "        destination: https://example.invalid/api/*",
  "  - name: worker",
  "    autoDeployTrigger: off", // ambiguous-scalar, and a valid trigger
  "    envVars:",
  "      - key: DATABASE_URL",
  "        fromDatabase:",
  "          name: nope", // dangling-ref
  "          property: connectionString",
  "databases:",
  "  - name: db", // immutable-field
  "envVarGroups: not-a-list", // shape
  "",
].join("\n");

describe("checkRenderConfig", () => {
  it("reports every problem at once rather than the first", () => {
    const checks = checkRenderConfig(EVERY_PROBLEM)
      .map((v) => v.check)
      .sort();
    expect(checks).toEqual([
      "ambiguous-scalar",
      "catch-all-last",
      "dangling-ref",
      "deploy-trigger",
      "immutable-field",
      "shape",
      "unowned-value",
    ]);
  });

  /**
   * Guards the fixture above against the slow failure: a check added later,
   * wired into checkRenderConfig, and never given an instance in that fixture.
   * It would be unwireable without turning anything red, which is the exact
   * hole this pair of tests exists to close.
   */
  it("has a composite fixture covering every check the module can emit", () => {
    const emitted = new Set(
      checkRenderConfig(EVERY_PROBLEM).map((v) => v.check),
    );

    // Every member of the Violation["check"] union. Adding a variant to that
    // union without adding it here fails the type check on this array.
    const allChecks: ReadonlyArray<Violation["check"]> = [
      "shape",
      "catch-all-last",
      "unowned-value",
      "deploy-trigger",
      "ambiguous-scalar",
      "dangling-ref",
      "immutable-field",
    ];

    for (const check of allChecks) {
      expect(
        emitted.has(check),
        `${check} has no instance in the fixture`,
      ).toBe(true);
    }
  });

  it("throws rather than passing when the document is not a mapping", () => {
    // A parse that yields null must never read as "no violations found".
    expect(() => checkRenderConfig("")).toThrow(/did not parse/);
  });

  it("throws on malformed yaml rather than reporting nothing", () => {
    expect(() =>
      checkRenderConfig("services:\n  - name: a\n   bad: indent\n"),
    ).toThrow(/not valid YAML/);
  });

  /**
   * The yaml parser quotes the offending source line in its own message, and
   * render.yaml sits next to secrets, so that message must never reach a log.
   *
   * The fixture is proved before it is used. An earlier version of this test
   * passed against a parser message that quoted a DIFFERENT line from the one
   * carrying the sentinel, so it went green with the guarantee removed. The
   * first assertion is what makes the rest of it mean anything.
   */
  it.each([
    ["a flow sequence", "a: [SENTINEL-9f3a, }\n"],
    ["a tab indent", "a:\n\tSENTINEL-9f3a: 1\n"],
  ])(
    "does not put the offending source line into the parse error (%s)",
    (_name, malformed) => {
      const raw = parseDocument(malformed).errors[0]?.message ?? "";
      expect(raw, "fixture does not reach the parser message").toContain(
        "SENTINEL-9f3a",
      );

      let message = "";
      try {
        checkRenderConfig(malformed);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain("not valid YAML");
      expect(message).not.toContain("SENTINEL-9f3a");
    },
  );
});
