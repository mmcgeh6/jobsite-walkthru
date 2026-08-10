import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import type { Violation } from "./check-render-config.js";
import {
  REPO_OWNED_VALUES,
  RENDER_YAML_PATH,
  checkAmbiguousScalars,
  checkCatchAllLast,
  checkDanglingRefs,
  checkDeployTrigger,
  checkImmutableFields,
  checkRenderConfig,
  checkUnownedValues,
} from "./check-render-config.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const realYaml = readFileSync(path.join(repoRoot, RENDER_YAML_PATH), "utf8");

/**
 * Every check below is asserted in BOTH directions on purpose. A test that only
 * proves "the bad input is rejected" passes just as well when the function has
 * been gutted to return everything, and a test that only proves "the good input
 * is accepted" passes when it has been gutted to return nothing. One of each is
 * what pins the behaviour down.
 */

describe("the committed render.yaml", () => {
  it("passes every check", () => {
    expect(checkRenderConfig(realYaml)).toEqual([]);
  });

  /**
   * The gate is only worth its runtime if a variable added later is covered by
   * default. This asserts the classification is total: every variable in the
   * real file is either owned by this repo, or explicitly not ours, or resolved
   * by Render. A new variable that is none of those fails here as well as in
   * checkUnownedValues, which is the point.
   *
   * Modelled on validate-query.test.ts, which asserts its coerced-key list has
   * not drifted from the schema it is supposed to describe.
   */
  it("classifies every environment variable it declares", () => {
    const doc = parse(realYaml) as {
      services?: { name?: string; envVars?: Record<string, unknown>[] }[];
    };
    const services = doc.services ?? [];
    expect(services.length).toBeGreaterThan(0);

    const seen: string[] = [];
    for (const service of services) {
      for (const envVar of service.envVars ?? []) {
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

  it("keeps every secret out of the file", () => {
    const doc = parse(realYaml) as {
      services?: { envVars?: Record<string, unknown>[] }[];
    };
    const withValues = (doc.services ?? [])
      .flatMap((s) => s.envVars ?? [])
      .filter((e) => "value" in e)
      .map((e) => String(e.key));

    expect(withValues.length).toBeGreaterThan(0);
    for (const key of withValues) {
      expect(REPO_OWNED_VALUES.has(key), `${key} carries a value`).toBe(true);
    }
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
    // The message has to name what gets shadowed, because that is the only
    // part a reader can act on.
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
  const service = (envVars: unknown[]) => [{ name: "api", envVars }];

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

  it("accepts a key Render resolves from a database", () => {
    expect(
      checkUnownedValues(
        service([
          {
            key: "DATABASE_URL",
            fromDatabase: { name: "db", property: "connectionString" },
          },
        ]),
      ),
    ).toEqual([]);
  });

  it("rejects a key with nothing behind it at all", () => {
    const found = checkUnownedValues(service([{ key: "ORPHAN" }]));
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("empty value");
  });

  it("treats sync: true as unowned rather than as a declaration", () => {
    // `sync: true` is not the same statement as `sync: false`, and reading it
    // as one would let a real variable through with nothing behind it.
    expect(
      checkUnownedValues(service([{ key: "ORPHAN", sync: true }])),
    ).toHaveLength(1);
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
    // If some parser reads `off` as false, the value is no longer the string
    // Render wants, and this must not be waved through as close enough.
    expect(
      checkDeployTrigger([{ name: "api", autoDeployTrigger: false }]),
    ).toHaveLength(1);
  });
});

describe("checkAmbiguousScalars", () => {
  it("accepts a quoted off", () => {
    expect(checkAmbiguousScalars('    autoDeployTrigger: "off"\n')).toEqual([]);
  });

  it("rejects a bare off", () => {
    const found = checkAmbiguousScalars("    autoDeployTrigger: off\n");
    expect(found).toHaveLength(1);
    expect(found[0]!.check).toBe("ambiguous-scalar");
  });

  it.each(["on", "yes", "no", "OFF", "Yes"])(
    "rejects the bare scalar %s",
    (scalar) => {
      expect(checkAmbiguousScalars(`  someKey: ${scalar}\n`)).toHaveLength(1);
    },
  );

  it("rejects a bare scalar that carries a trailing comment", () => {
    expect(
      checkAmbiguousScalars("  autoDeployTrigger: off # ordered elsewhere\n"),
    ).toHaveLength(1);
  });

  it("leaves true and false alone", () => {
    // These mean the same thing in both YAML versions, so they are not
    // ambiguous and flagging them would be noise that gets the gate switched off.
    expect(checkAmbiguousScalars("  autoDeploy: false\n")).toEqual([]);
  });

  it("reports the line number so the message is actionable", () => {
    const found = checkAmbiguousScalars("a: 1\nb: 2\n  someKey: off\n");
    expect(found[0]!.message).toContain("line 3");
  });
});

describe("checkDanglingRefs", () => {
  const withRef = (target: unknown) => [
    {
      name: "api",
      envVars: [
        {
          key: "DATABASE_URL",
          fromDatabase: { name: target, property: "connectionString" },
        },
      ],
    },
  ];

  it("accepts a reference to a declared database", () => {
    expect(checkDanglingRefs(withRef("db"), [{ name: "db" }])).toEqual([]);
  });

  it("rejects a reference to a database that is not declared", () => {
    const found = checkDanglingRefs(withRef("typo-db"), [{ name: "db" }]);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("typo-db");
  });

  it("rejects a reference when no database is declared at all", () => {
    expect(checkDanglingRefs(withRef("db"), [])).toHaveLength(1);
  });
});

describe("checkImmutableFields", () => {
  it("accepts a database that declares its major version", () => {
    expect(
      checkImmutableFields([{ name: "db", postgresMajorVersion: 18 }]),
    ).toEqual([]);
  });

  it("rejects a database that leaves the major version to a default", () => {
    const found = checkImmutableFields([{ name: "db" }]);
    expect(found).toHaveLength(1);
    expect(found[0]!.check).toBe("immutable-field");
  });
});

describe("checkRenderConfig", () => {
  /**
   * This fixture carries one instance of EVERY check on purpose, so that
   * unwiring any single check from checkRenderConfig turns this red.
   *
   * It is not decoration. A mutation run proved it: with the fixture carrying
   * no ambiguous scalar, deleting `...checkAmbiguousScalars(text)` from
   * checkRenderConfig left the whole suite green, because the direct tests for
   * that function still passed and nothing exercised the HANDOFF to it. Every
   * check needs a reason to appear here.
   */
  it("reports every problem at once rather than the first", () => {
    const broken = [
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
      "",
    ].join("\n");

    const checks = checkRenderConfig(broken)
      .map((v) => v.check)
      .sort();
    expect(checks).toEqual([
      "ambiguous-scalar",
      "catch-all-last",
      "dangling-ref",
      "deploy-trigger",
      "immutable-field",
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
      checkRenderConfig(
        [
          "services:",
          "  - name: web",
          "    autoDeployTrigger: commit",
          "    envVars:",
          "      - key: SOME_TOKEN",
          "        value: leaked",
          "    routes:",
          "      - source: /*",
          "        type: rewrite",
          "        destination: /index.html",
          "      - source: /api/*",
          "        type: rewrite",
          "        destination: https://example.invalid/api/*",
          "  - name: worker",
          "    autoDeployTrigger: off",
          "    envVars:",
          "      - key: DATABASE_URL",
          "        fromDatabase:",
          "          name: nope",
          "          property: connectionString",
          "databases:",
          "  - name: db",
          "",
        ].join("\n"),
      ).map((v) => v.check),
    );

    // Every member of the Violation["check"] union. Adding a variant to that
    // union without adding it here fails the type check on this array.
    const allChecks: ReadonlyArray<Violation["check"]> = [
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
    ).toThrow();
  });
});
