/**
 * Structural checks on `render.yaml`, the Render blueprint.
 *
 * WHY THIS EXISTS. That file describes production infrastructure and nothing
 * had ever verified it. It drifted: for seventeen days it declared six of the
 * fifteen environment variables that actually existed, named a deprecated
 * field, and carried a comment asserting a state that had stopped being true.
 * Nothing failed, because nothing was looking.
 *
 * WHAT THIS CANNOT DO. These checks read the file and only the file. They
 * cannot tell you whether production matches it, because that needs a Render
 * credential and CI does not have one. A green run here means "this file is
 * internally coherent and safe to apply", never "this file matches
 * production". The live comparison is a separate, credentialed gate.
 *
 * That split is deliberate and follows the one already in this repo:
 * `dropbox-sync-runner.ts` holds the rules that a test can reach and
 * `dropbox-sync-store.ts` holds the SQL that only a manual gate can execute.
 *
 * Five checks, each guarding a failure that is silent rather than loud:
 *
 *   1. CATCH-ALL-LAST   the `/*` route stays below every more specific route
 *   2. UNOWNED-VALUE    no variable carries a literal value unless this repo
 *                       genuinely owns it
 *   3. DEPLOY-TRIGGER   every service states its deploy trigger rather than
 *                       inheriting Render's default
 *   4. AMBIGUOUS-SCALAR no `off`/`on`/`yes`/`no` left unquoted, because YAML
 *                       1.1 and 1.2 disagree about what those mean
 *   5. DANGLING-REF     every `fromDatabase` names a database this file declares
 *
 * Plus one shape check: a database must declare `postgresMajorVersion`, which
 * cannot be changed after creation and must not be left to a default.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

export interface Violation {
  check:
    | "catch-all-last"
    | "unowned-value"
    | "deploy-trigger"
    | "ambiguous-scalar"
    | "dangling-ref"
    | "immutable-field";
  message: string;
}

/**
 * The ONLY variables this repository is allowed to give a literal value to.
 *
 * An allowlist on a structural fact, never a denylist on the text of a value.
 * A denylist ("reject anything that looks like a token") passes for every
 * secret whose shape nobody predicted, and the whole point is that this file is
 * committed and shipped to the client. Adding a key here is a deliberate claim
 * that the value is ours, is not secret, and belongs in version control.
 *
 * Everything absent from this list must declare `sync: false` (the value lives
 * in the Render dashboard) or `fromDatabase` (Render resolves it).
 */
export const REPO_OWNED_VALUES: ReadonlySet<string> = new Set([
  "NODE_ENV",
  "DATA_DIR",
  "SENTRY_ENVIRONMENT",
  "BASE_PATH",
  "PORT",
  "VITE_SENTRY_ENVIRONMENT",
]);

interface EnvVar {
  key?: unknown;
  value?: unknown;
  sync?: unknown;
  fromDatabase?: unknown;
}

interface Route {
  source?: unknown;
  type?: unknown;
  destination?: unknown;
}

interface Service {
  name?: unknown;
  autoDeployTrigger?: unknown;
  envVars?: unknown;
  routes?: unknown;
}

interface Database {
  name?: unknown;
  postgresMajorVersion?: unknown;
}

export interface Blueprint {
  services?: unknown;
  databases?: unknown;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function serviceLabel(service: Service, index: number): string {
  return typeof service.name === "string" ? service.name : `services[${index}]`;
}

/**
 * Render assigns route priority by the order routes appear in this file, and
 * matches in that order rather than by specificity. So a `/*` catch-all placed
 * above the `/api/*` rewrite swallows every API call and answers it with
 * index.html.
 *
 * The reason this is worth a check rather than a comment is the failure shape.
 * It is not a 500 or a blank page. Every request returns 200 with valid HTML,
 * the front end loads, and the API simply appears to return nonsense. There is
 * nothing in a log to find.
 */
export function checkCatchAllLast(services: unknown): Violation[] {
  const violations: Violation[] = [];

  asArray(services).forEach((rawService, index) => {
    const service = asRecord(rawService) as Service;
    const routes = asArray(service.routes) as Route[];
    const label = serviceLabel(service, index);

    routes.forEach((route, routeIndex) => {
      const source = asRecord(route).source;
      if (source !== "/*") return;
      if (routeIndex === routes.length - 1) return;

      const shadowed = routes
        .slice(routeIndex + 1)
        .map((r) => asRecord(r).source)
        .filter((s): s is string => typeof s === "string");

      violations.push({
        check: "catch-all-last",
        message:
          `${label} declares the catch-all route '/*' at position ${routeIndex + 1} of ${routes.length}, ` +
          `above ${shadowed.map((s) => `'${s}'`).join(", ")}.\n` +
          `  Render matches routes in the order they are written here, not by specificity, so every\n` +
          `  request to those routes would be answered by the catch-all instead.\n` +
          `  For '/api/*' that means every API call returns index.html with status 200: the front end\n` +
          `  loads, nothing errors, and there is nothing in a log to find.\n` +
          `  Fix: move '/*' below every more specific route. It must always be last.`,
      });
    });
  });

  return violations;
}

/**
 * Closed by default. A variable may carry a literal `value` only if it is named
 * in REPO_OWNED_VALUES; otherwise it must say `sync: false` or `fromDatabase`.
 *
 * This is the check that stops a secret being committed, and it also catches
 * the quieter failure: a variable declared with neither a value nor `sync:
 * false` is not a secret kept safe, it is a variable Render will try to set to
 * nothing.
 */
export function checkUnownedValues(services: unknown): Violation[] {
  const violations: Violation[] = [];

  asArray(services).forEach((rawService, index) => {
    const service = asRecord(rawService) as Service;
    const label = serviceLabel(service, index);

    (asArray(service.envVars) as EnvVar[]).forEach((rawVar, varIndex) => {
      const envVar = asRecord(rawVar) as EnvVar;
      const key =
        typeof envVar.key === "string" ? envVar.key : `envVars[${varIndex}]`;

      const hasValue = "value" in envVar;
      const declaresUnowned = envVar.sync === false;
      const fromDatabase = "fromDatabase" in envVar;

      if (hasValue && !REPO_OWNED_VALUES.has(key)) {
        violations.push({
          check: "unowned-value",
          message:
            `${label} gives '${key}' a literal value, but '${key}' is not in REPO_OWNED_VALUES.\n` +
            `  This file is committed and is delivered to the client, so a value here is a value\n` +
            `  published for ever, and git history keeps it after any later edit.\n` +
            `  Fix: if the value is a secret, or is the client's to change, declare 'sync: false' and\n` +
            `  keep the value in the Render dashboard. If this repository genuinely owns it, add '${key}'\n` +
            `  to REPO_OWNED_VALUES in scripts/src/check-render-config.ts and say why in the comment.`,
        });
        return;
      }

      if (!hasValue && !declaresUnowned && !fromDatabase) {
        violations.push({
          check: "unowned-value",
          message:
            `${label} declares '${key}' with no value, no 'sync: false' and no 'fromDatabase'.\n` +
            `  That is not a secret being kept out of the repository, it is a variable with nothing\n` +
            `  behind it. Applying the blueprint would set it to an empty value in production.\n` +
            `  Fix: add 'sync: false' if the value lives in the dashboard, or give it a value if this\n` +
            `  repository owns it (and add the key to REPO_OWNED_VALUES).`,
        });
      }
    });
  });

  return violations;
}

/**
 * Render defaults a new service's deploy trigger to ON. That default already
 * cost this project a production defect: the static site auto-deployed on every
 * merge while the API did not, so a new front end ran against an old server.
 *
 * Deploy ordering lives in .github/workflows/deploy.yml because Render's own
 * toggle cannot express "after". A service that does not state its trigger here
 * is one Render is free to deploy on its own schedule, racing that workflow.
 */
export function checkDeployTrigger(services: unknown): Violation[] {
  const violations: Violation[] = [];

  asArray(services).forEach((rawService, index) => {
    const service = asRecord(rawService) as Service;
    const label = serviceLabel(service, index);

    if (service.autoDeployTrigger === undefined) {
      violations.push({
        check: "deploy-trigger",
        message:
          `${label} does not declare 'autoDeployTrigger'.\n` +
          `  Render defaults a new service to deploying on every commit. Deploy ordering is owned by\n` +
          `  .github/workflows/deploy.yml, which sends the API first because its deploy carries the\n` +
          `  schema migration, so a service deploying on its own races it and can put a new front end\n` +
          `  in front of an old server. That has happened here before.\n` +
          `  Fix: add 'autoDeployTrigger: "off"' to ${label}.`,
      });
      return;
    }

    if (service.autoDeployTrigger !== "off") {
      violations.push({
        check: "deploy-trigger",
        message:
          `${label} sets autoDeployTrigger to ${JSON.stringify(service.autoDeployTrigger)}.\n` +
          `  Every service in this blueprint is deployed by .github/workflows/deploy.yml, in an order\n` +
          `  Render cannot express. Any value other than "off" hands that decision back to Render.\n` +
          `  Fix: set 'autoDeployTrigger: "off"', or change the deploy workflow first and then this.`,
      });
    }
  });

  return violations;
}

/**
 * `off`, `on`, `yes` and `no` are booleans in YAML 1.1 and plain strings in
 * YAML 1.2. Render's parser is not ours to inspect, so an unquoted one of these
 * means a different thing depending on who reads it, and `autoDeployTrigger`
 * takes the STRING "off". Quoting removes the ambiguity entirely.
 *
 * This is the one check that reads the raw text rather than the parsed
 * document, and it has to: by the time the document is parsed the ambiguity has
 * already been resolved, one way or the other, and the evidence is gone.
 */
export function checkAmbiguousScalars(text: string): Violation[] {
  const violations: Violation[] = [];
  const ambiguous = /^\s*([A-Za-z][\w-]*)\s*:\s*(off|on|yes|no)\s*(?:#.*)?$/i;

  text.split("\n").forEach((line, index) => {
    const match = ambiguous.exec(line);
    if (!match) return;

    violations.push({
      check: "ambiguous-scalar",
      message:
        `render.yaml line ${index + 1} sets '${match[1]}' to the unquoted scalar '${match[2]}'.\n` +
        `  YAML 1.1 reads that as a boolean and YAML 1.2 reads it as a string, so its meaning depends\n` +
        `  on which parser opens the file. Render's is not ours to inspect.\n` +
        `  Fix: quote it, for example '${match[1]}: "${match[2]}"'.`,
    });
  });

  return violations;
}

/**
 * A `fromDatabase` naming a database this file does not declare is not a
 * validation error at sync time, it is a variable Render cannot resolve. The
 * one that matters here is DATABASE_URL: the API starts, every query fails, and
 * the health check is the only thing that says so.
 */
export function checkDanglingRefs(
  services: unknown,
  databases: unknown,
): Violation[] {
  const declared = new Set(
    asArray(databases)
      .map((db) => asRecord(db).name)
      .filter((name): name is string => typeof name === "string"),
  );

  const violations: Violation[] = [];

  asArray(services).forEach((rawService, index) => {
    const service = asRecord(rawService) as Service;
    const label = serviceLabel(service, index);

    (asArray(service.envVars) as EnvVar[]).forEach((rawVar, varIndex) => {
      const envVar = asRecord(rawVar) as EnvVar;
      if (!("fromDatabase" in envVar)) return;

      const key =
        typeof envVar.key === "string" ? envVar.key : `envVars[${varIndex}]`;
      const target = asRecord(envVar.fromDatabase).name;

      if (typeof target !== "string" || !declared.has(target)) {
        violations.push({
          check: "dangling-ref",
          message:
            `${label} resolves '${key}' from database ${JSON.stringify(target)}, which this file does ` +
            `not declare.\n` +
            `  Declared databases: ${declared.size > 0 ? [...declared].map((d) => `'${d}'`).join(", ") : "none"}.\n` +
            `  Render cannot resolve the reference, so the variable arrives empty. For DATABASE_URL that\n` +
            `  means the service starts and every query fails.\n` +
            `  Fix: correct the name, or declare the database under the top-level 'databases:' key.`,
        });
      }
    });
  });

  return violations;
}

/**
 * `postgresMajorVersion` cannot be changed after the database is created. A
 * blueprint that omits it is one whose declared version is whatever Render
 * happened to default to on the day it ran, which is not a thing this file can
 * claim to be the source of truth for.
 */
export function checkImmutableFields(databases: unknown): Violation[] {
  return asArray(databases)
    .map((rawDatabase, index): Violation | null => {
      const database = asRecord(rawDatabase) as Database;
      const label =
        typeof database.name === "string"
          ? database.name
          : `databases[${index}]`;

      if (database.postgresMajorVersion !== undefined) return null;

      return {
        check: "immutable-field",
        message:
          `${label} does not declare 'postgresMajorVersion'.\n` +
          `  That value cannot be changed after the database is created, so leaving it out means this\n` +
          `  file does not state something it can never fix later.\n` +
          `  Fix: read the live value and declare it. It is in the Render dashboard, or via\n` +
          `  'GET /v1/postgres/{id}' as the 'version' field.`,
      };
    })
    .filter((v): v is Violation => v !== null);
}

/**
 * Runs every check and returns all violations rather than the first, so one run
 * reports everything that is wrong instead of one thing per push.
 *
 * Takes the raw text as well as the parsed document because one check has to
 * see the text, and because parsing here rather than in `main` is what lets the
 * tests drive the whole thing from a string.
 */
export function checkRenderConfig(text: string): Violation[] {
  const parsed = parse(text) as Blueprint | null;

  if (parsed === null || typeof parsed !== "object") {
    throw new Error("render.yaml did not parse to a mapping");
  }

  return [
    ...checkCatchAllLast(parsed.services),
    ...checkUnownedValues(parsed.services),
    ...checkDeployTrigger(parsed.services),
    ...checkAmbiguousScalars(text),
    ...checkDanglingRefs(parsed.services, parsed.databases),
    ...checkImmutableFields(parsed.databases),
  ];
}

export const RENDER_YAML_PATH = "render.yaml";

function main(): void {
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../..",
  );

  let text: string;
  try {
    text = readFileSync(path.join(repoRoot, RENDER_YAML_PATH), "utf8");
  } catch (error) {
    // Exit 2, not 1, and not 0. This is "nothing was checked", which is a
    // different outcome from "checked and found problems" and must never be
    // mistaken for "checked and found none".
    console.error(
      `check-render-config: could not read ${RENDER_YAML_PATH} at ${repoRoot}.\n` +
        `  NOTHING was checked. This is not a pass.\n` +
        `  ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(2);
  }

  let violations: Violation[];
  try {
    violations = checkRenderConfig(text);
  } catch (error) {
    console.error(
      `check-render-config: ${RENDER_YAML_PATH} could not be parsed, so NOTHING was checked.\n` +
        `  ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(2);
  }

  if (violations.length === 0) {
    console.log(
      "check-render-config: routes, value ownership, deploy triggers, scalar quoting, database " +
        "references and immutable fields all OK.\n" +
        "  This checked the FILE only. It did not compare anything against the live Render services,\n" +
        "  which needs a credential CI does not have. A green run here is not proof that production\n" +
        "  matches this file.",
    );
    return;
  }

  console.error(
    `check-render-config: ${violations.length} problem(s) found in ${RENDER_YAML_PATH}.\n` +
      `Applying the blueprint writes this file over production, so a problem here is a problem that\n` +
      `gets applied rather than reported.\n`,
  );
  for (const v of violations) {
    console.error(`[${v.check}] ${v.message}\n`);
  }
  process.exit(1);
}

// Only run when invoked directly, so the test file can import the checks.
// Resolved paths rather than a string-built file:// URL, for the reason spelled
// out in check-migrations.ts: a mismatch silently skips main() and exits 0
// having checked nothing.
if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  main();
}
