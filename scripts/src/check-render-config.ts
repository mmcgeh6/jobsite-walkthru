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
 * TWO INVARIANTS THIS FILE HOLDS ITSELF TO, both of which it got wrong first:
 *
 *   FAIL CLOSED. A shape this does not understand is a violation, never a
 *   silent skip. The first version coerced anything unexpected to an empty
 *   array, so `services:` written as a mapping instead of a list skipped every
 *   check and reported green. That is the exact failure this gate exists to
 *   prevent, reproduced inside the gate.
 *
 *   NEVER PRINT FILE CONTENT. This program reads a file that neighbours
 *   secrets, and its output lands in a CI log that is public to anyone with
 *   repository access and is kept for ever. It prints keys, positions and
 *   values drawn from a fixed safe set. It never prints a parser message,
 *   because YAML parse errors quote the source line.
 *
 * Checks, each guarding a failure that is silent rather than loud:
 *
 *   1. SHAPE            the document is the shape the rest of this file assumes
 *   2. CATCH-ALL-LAST   the `/*` route stays below every more specific route
 *   3. UNOWNED-VALUE    no variable carries a literal value unless this repo
 *                       genuinely owns it
 *   4. DEPLOY-TRIGGER   every service states its deploy trigger rather than
 *                       inheriting Render's default
 *   5. AMBIGUOUS-SCALAR no `off`/`on`/`yes`/`no` left unquoted, because YAML
 *                       1.1 and 1.2 disagree about what those mean
 *   6. DANGLING-REF     every `fromDatabase` names a database this file declares
 *   7. IMMUTABLE-FIELD  a database states the version it can never change later
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPair, isScalar, parseDocument, Scalar } from "yaml";

/**
 * Thrown by this module, and the only kind of error whose message `main` will
 * print.
 *
 * Sanitising one throw site is a habit, not a property. The parse-error path
 * was carefully redacted while `doc.toJS()` threw straight past it: an
 * unresolved YAML alias throws with the alias NAME in the message, and an
 * anchor name may contain the characters an API key is made of. Everything the
 * yaml library throws is now described by its type instead of quoted.
 */
export class BlueprintError extends Error {
  override readonly name = "BlueprintError";
}

export interface Violation {
  check:
    | "shape"
    | "catch-all-last"
    | "unowned-value"
    | "deploy-trigger"
    | "ambiguous-scalar"
    | "dangling-ref"
    | "immutable-field"
    | "local-only-var";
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
 */
export const REPO_OWNED_VALUES: ReadonlySet<string> = new Set([
  "NODE_ENV",
  "DATA_DIR",
  "SENTRY_ENVIRONMENT",
  "BASE_PATH",
  "PORT",
  "VITE_SENTRY_ENVIRONMENT",
]);

/**
 * Every field in Render's `envVarFromKeyValue` that puts a literal into the
 * file. `previewValue` is the one that is easy to miss and it is why this is a
 * list rather than a single string: a variable can declare `sync: false` and
 * still commit a secret through `previewValue`, which looked correct to the
 * first version of this gate.
 *
 * `generateValue` is deliberately absent. Render generates that value itself,
 * so nothing is committed.
 */
export const LITERAL_VALUE_FIELDS = ["value", "previewValue"] as const;

/**
 * The ways a variable can declare that its value comes from somewhere other
 * than this file. From Render's schema: `envVarFromDatabase`,
 * `envVarFromService`, `envVarFromGroup`, plus `sync: false` and
 * `generateValue` on `envVarFromKeyValue`.
 */
const NON_LITERAL_SOURCES = [
  "fromDatabase",
  "fromService",
  "fromGroup",
  "generateValue",
] as const;

/** Render's supported major versions, from https://render.com/schema/render.yaml.json */
export const POSTGRES_MAJOR_VERSIONS: ReadonlySet<string> = new Set([
  "10",
  "11",
  "12",
  "13",
  "14",
  "15",
  "16",
  "17",
  "18",
]);

/**
 * The only values this program will ever echo out of the file, beyond keys and
 * positions. Everything else is described by its type.
 *
 * This is what makes "never prints a secret" a property of the program rather
 * than a property of each message someone remembers to write carefully. A
 * future message that interpolates a parsed value gets a type name, not the
 * value, unless the value is in this set.
 */
export const ECHOABLE: ReadonlySet<string> = new Set([
  "off",
  "on",
  "yes",
  "no",
  "true",
  "false",
  "commit",
  "checksPass",
]);

/**
 * Renders a parsed value for a message. Safe by construction: anything not in
 * ECHOABLE is reduced to its type.
 */
export function safeEcho(value: unknown): string {
  if (value === undefined) return "nothing";
  if (value === null) return "null";
  if (typeof value === "string" && ECHOABLE.has(value)) return `"${value}"`;
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") return "a number";
  if (typeof value === "string") return "a string";
  if (Array.isArray(value)) return "a list";
  if (typeof value === "object") return "a mapping";
  return `a ${typeof value}`;
}

/** A Render resource name, as Render accepts it. */
export const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;

/**
 * A Render identifier is not user content, so echoing one is safe when it
 * actually looks like one. Anything else is described rather than printed,
 * because a file malformed enough to put something else there is a file whose
 * contents are not to be trusted into a permanent log.
 *
 * Every place this module echoes a name, a key or a path goes through one of
 * these three helpers. That is the difference between an invariant and a habit:
 * the first version applied a check like this to exactly one field, and a
 * review then printed a secret in full through four of the others.
 *
 * The anchored pattern also rules out newlines, which matters for a second
 * reason. An unvalidated name carrying a newline can forge a line that reads
 * exactly like this gate's own diagnostic output.
 *
 * WHAT THIS DOES NOT PROMISE. A string that is ITSELF shaped like a Render
 * identifier is echoed, and a token made only of letters, digits and hyphens
 * under 63 characters is shaped like one. The property held here is "bounded
 * and validated", not "provably not a secret", and the difference is worth
 * stating rather than papering over: the identifier is what makes a message
 * actionable, and describing every name as `services[0]` would trade a real
 * cost for a guarantee this cannot honestly make. The leak paths that mattered
 * were the unbounded ones, where a pasted dotenv line or a webhook path lands.
 */
export function safeName(value: unknown): string {
  return typeof value === "string" && NAME_PATTERN.test(value)
    ? `'${value}'`
    : safeEcho(value);
}

/** An environment variable key, which may lead with an underscore. */
export function safeKey(value: unknown): string | null {
  return typeof value === "string" &&
    /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value)
    ? value
    : null;
}

/**
 * A route source. Bounded in length as well as character set: a path is a
 * plausible carrier for bearer material (webhook receiver paths, signed
 * callback paths), and the actionable part of a route message is the position
 * rather than the path.
 */
export function safePath(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9/_.*-]{1,64}$/.test(value)
    ? `'${value}'`
    : "a route source";
}

interface EnvVar {
  key?: unknown;
  sync?: unknown;
  [field: string]: unknown;
}

interface Service {
  name?: unknown;
  autoDeployTrigger?: unknown;
  envVars?: unknown;
  routes?: unknown;
  headers?: unknown;
}

interface Database {
  name?: unknown;
  postgresMajorVersion?: unknown;
}

export interface Blueprint {
  services?: unknown;
  databases?: unknown;
  envVarGroups?: unknown;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function label(
  named: { name?: unknown },
  collection: string,
  index: number,
): string {
  // Validated, not merely present. A name is interpolated into four different
  // messages, so an unvalidated one is four leak paths and a log-injection
  // primitive. Falling back to the positional label loses nothing a reader
  // needs: the index locates the entry just as well.
  return typeof named.name === "string" && NAME_PATTERN.test(named.name)
    ? named.name
    : `${collection}[${index}]`;
}

/**
 * Runs first, and everything after it may assume the shapes it accepted. Its
 * whole job is to refuse to guess: a key that is present but the wrong shape is
 * reported, not coerced away.
 */
export function checkShape(doc: Blueprint): Violation[] {
  const violations: Violation[] = [];

  // Absence is the fail-open case that survives every type check below:
  // `requireList` returns null for undefined, and every downstream check guards
  // on Array.isArray and returns []. So a file reduced to one unrelated mapping
  // key still parses to a mapping and yields zero violations, and a truncated
  // file or a bad merge reads as "checked and found none".
  const requirePresent = (value: unknown, where: string) => {
    if (value !== undefined) return;
    violations.push({
      check: "shape",
      message:
        `render.yaml declares no '${where}'.\n` +
        `  Every check that reads ${where} then finds nothing to look at and reports no problems,\n` +
        `  so an emptied or truncated file would pass this gate green.\n` +
        `  Fix: declare ${where}. If the resource genuinely went away, change this check as well,\n` +
        `  so that its absence is a decision on the record rather than a silent pass.`,
    });
  };

  requirePresent(doc.services, "services");
  requirePresent(doc.databases, "databases");

  const requireList = (value: unknown, where: string): unknown[] | null => {
    if (value === undefined) return null;
    if (Array.isArray(value)) return value;
    violations.push({
      check: "shape",
      message:
        `${where} is ${safeEcho(value)}, but Render's blueprint schema declares it as a list.\n` +
        `  Every check that reads ${where} would otherwise find nothing to look at and report no\n` +
        `  problems, which is worse than reporting this one.\n` +
        `  Fix: write it as a YAML sequence, with a '- ' before each entry.`,
    });
    return null;
  };

  const requireMappings = (
    list: unknown[] | null,
    where: string,
  ): Record<string, unknown>[] => {
    if (list === null) return [];
    const ok: Record<string, unknown>[] = [];
    list.forEach((entry, index) => {
      if (isMapping(entry)) {
        ok.push(entry);
        return;
      }
      violations.push({
        check: "shape",
        message:
          `${where}[${index}] is ${safeEcho(entry)}, but every entry there must be a mapping.\n` +
          `  Fix: give it the keys Render expects, starting with 'name'.`,
      });
    });
    return ok;
  };

  const services = requireMappings(
    requireList(doc.services, "services"),
    "services",
  );
  requireMappings(requireList(doc.databases, "databases"), "databases");
  const groups = requireMappings(
    requireList(doc.envVarGroups, "envVarGroups"),
    "envVarGroups",
  );

  services.forEach((service, index) => {
    const name = label(service, "services", index);
    requireList(service.envVars, `${name}.envVars`);
    requireList(service.routes, `${name}.routes`);
    requireList(service.headers, `${name}.headers`);
  });

  // Same treatment as a service's own list. Without it, a group whose envVars
  // is a mapping is skipped by collectEnvVars and the gate reports green on a
  // committed literal, which is the fail-open shape this check exists to end.
  groups.forEach((group, index) => {
    requireList(
      group.envVars,
      `${label(group, "envVarGroups", index)}.envVars`,
    );
  });

  return violations;
}

/** Collects every env var declaration in the document, wherever it lives. */
function collectEnvVars(doc: Blueprint): { owner: string; envVar: EnvVar }[] {
  const collected: { owner: string; envVar: EnvVar }[] = [];

  const take = (owner: string, list: unknown) => {
    if (!Array.isArray(list)) return;
    list.forEach((entry, index) => {
      if (!isMapping(entry)) return;
      collected.push({
        owner:
          safeKey(entry.key) !== null
            ? `${owner} '${safeKey(entry.key)}'`
            : `${owner} envVars[${index}]`,
        envVar: entry as EnvVar,
      });
    });
  };

  if (Array.isArray(doc.services)) {
    doc.services.forEach((raw, index) => {
      if (!isMapping(raw)) return;
      take(label(raw as Service, "services", index), (raw as Service).envVars);
    });
  }
  // Render also allows envVarGroups at the top level, and a group is just as
  // committed as a service's own list. Missing this was how `previewValue`
  // could have walked in through a second door after the first was shut.
  if (Array.isArray(doc.envVarGroups)) {
    doc.envVarGroups.forEach((raw, index) => {
      if (!isMapping(raw)) return;
      take(label(raw, "envVarGroups", index), raw.envVars);
    });
  }

  return collected;
}

/**
 * Render matches routes in the order they are written here, not by specificity,
 * so a `/*` catch-all placed above the `/api/*` rewrite swallows every API call
 * and answers it with index.html.
 *
 * Worth a check rather than a comment because of the failure shape. It is not a
 * 500 or a blank page. Every request returns 200 with valid HTML, the front end
 * loads, and the API simply appears to return nonsense.
 */
export function checkCatchAllLast(services: unknown): Violation[] {
  const violations: Violation[] = [];
  if (!Array.isArray(services)) return violations;

  services.forEach((rawService, index) => {
    if (!isMapping(rawService)) return;
    const routes = (rawService as Service).routes;
    if (!Array.isArray(routes)) return;
    const name = label(rawService as Service, "services", index);

    routes.forEach((route, routeIndex) => {
      if (!isMapping(route) || route.source !== "/*") return;
      if (routeIndex === routes.length - 1) return;

      const shadowed = routes
        .slice(routeIndex + 1)
        .map((r) => (isMapping(r) ? r.source : undefined))
        .filter((s) => s !== undefined)
        .map(safePath);

      violations.push({
        check: "catch-all-last",
        message:
          `${name} declares the catch-all route '/*' at position ${routeIndex + 1} of ${routes.length}, ` +
          `above ${shadowed.length > 0 ? shadowed.join(", ") : `${routes.length - routeIndex - 1} later route(s)`}.\n` +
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
 * Closed by default. A variable may carry a literal only if it is named in
 * REPO_OWNED_VALUES; otherwise it must declare where the value comes from.
 *
 * "A literal" means any of LITERAL_VALUE_FIELDS, not just `value`. The first
 * version of this check looked at `value` alone, which left `previewValue` as
 * an open door for exactly the thing the check exists to stop.
 */
export function checkUnownedValues(doc: Blueprint): Violation[] {
  const violations: Violation[] = [];

  for (const { owner, envVar } of collectEnvVars(doc)) {
    const key = typeof envVar.key === "string" ? envVar.key : null;
    const literals = LITERAL_VALUE_FIELDS.filter((field) => field in envVar);
    const sources = NON_LITERAL_SOURCES.filter((field) => field in envVar);
    const declaresUnowned = envVar.sync === false;

    if (literals.length > 0 && (key === null || !REPO_OWNED_VALUES.has(key))) {
      violations.push({
        check: "unowned-value",
        message:
          `${owner} sets ${literals.map((f) => `'${f}'`).join(" and ")}, but that key is not in ` +
          `REPO_OWNED_VALUES.\n` +
          `  This file is committed and is delivered to the client, so a literal here is published for\n` +
          `  ever, and git history keeps it after any later edit.\n` +
          `  Fix: if the value is a secret, or is the client's to change, declare 'sync: false' and keep\n` +
          `  the value in the Render dashboard. If this repository genuinely owns it, add the key to\n` +
          `  REPO_OWNED_VALUES in scripts/src/check-render-config.ts and say why in the comment.`,
      });
      continue;
    }

    if (literals.length === 0 && sources.length === 0 && !declaresUnowned) {
      violations.push({
        check: "unowned-value",
        message:
          `${owner} declares no value, no 'sync: false', and no source such as ` +
          `${NON_LITERAL_SOURCES.map((f) => `'${f}'`).join(", ")}.\n` +
          `  That is not a secret being kept out of the repository, it is a variable with nothing\n` +
          `  behind it. Applying the blueprint would set it to an empty value in production.\n` +
          `  Fix: add 'sync: false' if the value lives in the dashboard, or give it a value if this\n` +
          `  repository owns it (and add the key to REPO_OWNED_VALUES).`,
      });
    }
  }

  return violations;
}

/**
 * `services[].headers[].value` is a third way Render's schema lets a literal
 * into this file, after `previewValue` and `envVarGroups`. There are no headers
 * declared today, so the correct allowlist is empty and adding one is a
 * deliberate claim that the value belongs in version control, exactly as for an
 * environment variable.
 */
export const REPO_OWNED_HEADER_VALUES: ReadonlySet<string> = new Set([]);

export function checkHeaderValues(services: unknown): Violation[] {
  const violations: Violation[] = [];
  if (!Array.isArray(services)) return violations;

  services.forEach((rawService, index) => {
    if (!isMapping(rawService)) return;
    const headers = (rawService as Service).headers;
    if (!Array.isArray(headers)) return;
    const owner = label(rawService as Service, "services", index);

    headers.forEach((rawHeader, headerIndex) => {
      if (!isMapping(rawHeader)) return;
      if (!("value" in rawHeader)) return;
      // safeName, not safeKey: an HTTP header name allows hyphens and an
      // environment variable key does not.
      const raw = typeof rawHeader.name === "string" ? rawHeader.name : null;
      if (raw !== null && REPO_OWNED_HEADER_VALUES.has(raw)) return;
      const shown =
        raw !== null && NAME_PATTERN.test(raw)
          ? `'${raw}'`
          : `headers[${headerIndex}]`;

      violations.push({
        check: "unowned-value",
        message:
          `${owner} sets a value on header ${shown}, ` +
          `which is not in REPO_OWNED_HEADER_VALUES.\n` +
          `  A header value is committed and delivered to the client the same way an environment\n` +
          `  variable's is, and git history keeps it after any later edit. Response headers carry\n` +
          `  bearer material in practice.\n` +
          `  Fix: if the value is genuinely ours and not secret, add the header name to\n` +
          `  REPO_OWNED_HEADER_VALUES in scripts/src/check-render-config.ts and say why.`,
      });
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
/**
 * Variables that exist ONLY to make the local stack work, and would do damage
 * in a deployed service.
 *
 * `DATABASE_POOL_MAX` is the whole reason this check exists. `scripts/local-stack.mjs`
 * sets it to 1, because PGlite's socket server accepts a single connection.
 * The same variable on Render would serialise every request in the product
 * behind one socket: not an error, not a failed deploy, just a product that
 * gets slower under load with nothing in the logs to say why. It replaced a
 * hand-edit of `lib/db/src/index.ts` precisely so nobody has to remember to
 * revert anything, and this is the other half of that trade.
 *
 * Add to this set any variable whose correct production value is "absent".
 */
export const LOCAL_ONLY_VARS: ReadonlySet<string> = new Set([
  "DATABASE_POOL_MAX",
]);

/**
 * Refuse a local-only variable anywhere in the blueprint.
 *
 * Checked by KEY rather than by value, because every way of supplying it is
 * equally harmful: a literal, a sync: false placeholder, or a value pulled from
 * a group. The variable being named here at all is the defect.
 */
export function checkLocalOnlyVars(doc: Blueprint): Violation[] {
  const violations: Violation[] = [];

  const scan = (owner: string, envVars: unknown) => {
    if (!Array.isArray(envVars)) return;
    envVars.forEach((raw) => {
      if (!isMapping(raw)) return;
      const key = safeKey((raw as { key?: unknown }).key);
      if (key === null || !LOCAL_ONLY_VARS.has(key)) return;
      violations.push({
        check: "local-only-var",
        message:
          `${owner} declares '${key}', which exists only for the local stack.\n` +
          `  In a deployed service this is silent damage rather than a failure: DATABASE_POOL_MAX\n` +
          `  pins the connection pool, so the product serialises behind one socket and nothing in\n` +
          `  the logs says so.\n` +
          `  Fix: remove it here. scripts/local-stack.mjs sets it for the local run only.`,
      });
    });
  };

  const services = (doc as { services?: unknown }).services;
  if (Array.isArray(services)) {
    services.forEach((raw, index) => {
      if (!isMapping(raw)) return;
      scan(label(raw as Service, "services", index), (raw as Service).envVars);
    });
  }

  const groups = (doc as { envVarGroups?: unknown }).envVarGroups;
  if (Array.isArray(groups)) {
    groups.forEach((raw, index) => {
      if (!isMapping(raw)) return;
      const named = raw as { name?: unknown; envVars?: unknown };
      const shown =
        typeof named.name === "string" && NAME_PATTERN.test(named.name)
          ? `envVarGroup '${named.name}'`
          : `envVarGroups[${index}]`;
      scan(shown, named.envVars);
    });
  }

  return violations;
}

export function checkDeployTrigger(services: unknown): Violation[] {
  const violations: Violation[] = [];
  if (!Array.isArray(services)) return violations;

  services.forEach((rawService, index) => {
    if (!isMapping(rawService)) return;
    const service = rawService as Service;
    const name = label(service, "services", index);

    if (service.autoDeployTrigger === undefined) {
      violations.push({
        check: "deploy-trigger",
        message:
          `${name} does not declare 'autoDeployTrigger'.\n` +
          `  Render defaults a new service to deploying on every commit. Deploy ordering is owned by\n` +
          `  .github/workflows/deploy.yml, which sends the API first because its deploy carries the\n` +
          `  schema migration, so a service deploying on its own races it and can put a new front end\n` +
          `  in front of an old server. That has happened here before.\n` +
          `  Fix: add 'autoDeployTrigger: "off"' to ${name}.`,
      });
      return;
    }

    if (service.autoDeployTrigger !== "off") {
      violations.push({
        check: "deploy-trigger",
        message:
          `${name} sets autoDeployTrigger to ${safeEcho(service.autoDeployTrigger)}.\n` +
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
 * Reads the document's syntax tree rather than the text. A line-oriented regex
 * was tried first and was wrong in both directions: it missed quoted keys, flow
 * mappings and sequence entries, and it flagged the same words appearing inside
 * a block scalar, where they are ordinary string content. The tree knows which
 * scalars were written plain, which is exactly the question being asked.
 */
export function checkAmbiguousScalars(text: string): Violation[] {
  const violations: Violation[] = [];
  // logLevel silent because `yaml` reports some conditions through
  // process.emitWarning, which writes file content straight to stderr outside
  // every console call in this program, so no test spy can observe it.
  const doc = parseDocument(text, {
    keepSourceTokens: true,
    logLevel: "silent",
  });
  const ambiguous = /^(off|on|yes|no)$/i;

  const lineOf = (offset: number): number =>
    text.slice(0, offset).split("\n").length;

  const inspect = (node: unknown, describe: string) => {
    if (!isScalar(node)) return;
    if (node.type !== Scalar.PLAIN) return;
    const source = typeof node.source === "string" ? node.source : "";
    if (!ambiguous.test(source)) return;

    const offset = Array.isArray(node.range) ? node.range[0] : 0;
    violations.push({
      check: "ambiguous-scalar",
      message:
        `render.yaml line ${lineOf(offset)} sets ${describe} to the unquoted scalar '${source}'.\n` +
        `  YAML 1.1 reads that as a boolean and YAML 1.2 reads it as a string, so its meaning depends\n` +
        `  on which parser opens the file. Render's is not ours to inspect.\n` +
        `  Fix: quote it, for example '${source}' becomes '"${source}"'.`,
    });
  };

  // Walks pairs rather than every scalar so that a KEY spelled `off:` is not
  // reported as an ambiguous value, and so the message can name the key.
  const walk = (node: unknown): void => {
    if (isPair(node)) {
      // The key is file content, so it goes through the same allowlist as
      // every other echoed identifier. The VALUE side is safe for a different
      // reason: it is gated by an anchored pattern, so it can only ever be one
      // of eight words.
      inspect(
        node.value,
        isScalar(node.key) ? safeName(node.key.value) : "a key",
      );
      walk(node.value);
      return;
    }
    if (node && typeof node === "object" && "items" in node) {
      const items = (node as { items: unknown[] }).items;
      if (!Array.isArray(items)) return;
      for (const item of items) {
        inspect(item, "a list entry");
        walk(item);
      }
    }
  };

  walk(doc.contents);
  return violations;
}

/**
 * A `fromDatabase` naming a database this file does not declare is not a
 * validation error at sync time, it is a variable Render cannot resolve. The
 * one that matters here is DATABASE_URL: the API starts, every query fails, and
 * the health check is the only thing that says so.
 */
export function checkDanglingRefs(doc: Blueprint): Violation[] {
  const declared = new Set(
    (Array.isArray(doc.databases) ? doc.databases : [])
      .map((db) => (isMapping(db) ? db.name : undefined))
      .filter((name): name is string => typeof name === "string"),
  );

  const violations: Violation[] = [];

  for (const { owner, envVar } of collectEnvVars(doc)) {
    if (!("fromDatabase" in envVar)) continue;
    const from = envVar.fromDatabase;
    const target = isMapping(from) ? from.name : undefined;

    if (typeof target !== "string" || !declared.has(target)) {
      violations.push({
        check: "dangling-ref",
        message:
          `${owner} resolves from database ${safeName(target)}, which this file does not declare.\n` +
          `  Declared databases: ${declared.size > 0 ? [...declared].map(safeName).join(", ") : "none"}.\n` +
          `  Render cannot resolve the reference, so the variable arrives empty. For DATABASE_URL that\n` +
          `  means the service starts and every query fails.\n` +
          `  Fix: correct the name, or declare the database under the top-level 'databases:' key.`,
      });
    }
  }

  return violations;
}

/**
 * `postgresMajorVersion` cannot be changed after the database is created, so a
 * blueprint that omits it declares whatever Render defaulted to on the day it
 * ran, which is not something this file can claim to be the source of truth for.
 *
 * It is checked for TYPE as well as presence. Render's schema declares it a
 * string with an enum, and YAML turns an unquoted 18 into a number, which is a
 * mistake that looks completely correct in the file.
 */
export function checkImmutableFields(databases: unknown): Violation[] {
  const violations: Violation[] = [];
  if (!Array.isArray(databases)) return violations;

  databases.forEach((rawDatabase, index) => {
    if (!isMapping(rawDatabase)) return;
    const database = rawDatabase as Database;
    const name = label(database, "databases", index);
    const version = database.postgresMajorVersion;

    if (version === undefined) {
      violations.push({
        check: "immutable-field",
        message:
          `${name} does not declare 'postgresMajorVersion'.\n` +
          `  That value cannot be changed after the database is created, so leaving it out means this\n` +
          `  file does not state something it can never fix later.\n` +
          `  Fix: read the live value and declare it as a quoted string. It is in the Render dashboard,\n` +
          `  or via 'GET /v1/postgres/{id}' as the 'version' field.`,
      });
      return;
    }

    if (typeof version !== "string" || !POSTGRES_MAJOR_VERSIONS.has(version)) {
      violations.push({
        check: "immutable-field",
        message:
          `${name} declares 'postgresMajorVersion' as ${safeEcho(version)}.\n` +
          `  Render's schema declares that field a STRING from a fixed set, so an unquoted 18 is a\n` +
          `  number and not the value Render accepts. It looks entirely correct in the file.\n` +
          `  Fix: quote it. Supported: ${[...POSTGRES_MAJOR_VERSIONS].join(", ")}.`,
      });
    }
  });

  return violations;
}

/**
 * Runs every check and returns all violations rather than the first, so one run
 * reports everything that is wrong instead of one thing per push.
 *
 * Shape is checked first and its result does not short-circuit the rest: a file
 * with one malformed service should still hear about the other five things
 * wrong with it.
 */
export function checkRenderConfig(text: string): Violation[] {
  const doc = parseDocument(text, { logLevel: "silent" });

  if (doc.errors.length > 0) {
    // The parser's own message quotes the offending source line, and this file
    // sits next to secrets, so the message never leaves this process. Position
    // is enough to find it.
    const first = doc.errors[0]!;
    const pos = first.linePos?.[0];
    throw new BlueprintError(
      pos
        ? `render.yaml is not valid YAML (line ${pos.line}, column ${pos.col})`
        : "render.yaml is not valid YAML",
    );
  }

  // Inside the sanitised boundary on purpose: toJS throws on an unresolved
  // alias, and the alias NAME is in that message.
  let parsed: Blueprint | null;
  try {
    parsed = doc.toJS() as Blueprint | null;
  } catch (error) {
    throw new BlueprintError(
      `render.yaml could not be resolved into a document (${
        error instanceof Error ? error.name : typeof error
      })`,
    );
  }
  if (!isMapping(parsed)) {
    throw new BlueprintError("render.yaml did not parse to a mapping");
  }

  return [
    ...checkShape(parsed),
    ...checkCatchAllLast(parsed.services),
    ...checkUnownedValues(parsed),
    ...checkHeaderValues(parsed.services),
    ...checkDeployTrigger(parsed.services),
    ...checkLocalOnlyVars(parsed),
    ...checkAmbiguousScalars(text),
    ...checkDanglingRefs(parsed),
    ...checkImmutableFields(parsed.databases),
  ];
}

export const RENDER_YAML_PATH = "render.yaml";

function main(): void {
  // RENDER_CONFIG_ROOT exists so the tests can spawn this script exactly as CI
  // spawns it, against a throwaway fixture, and assert the EXIT CODE. Nothing
  // in production sets it. Same seam, and the same reason, as the optional
  // `cwd` on check-migrations.ts's git access.
  //
  // Without it the exit codes are unreachable by any test, and the exit code is
  // the only thing CI reads: turning `process.exit(1)` into `process.exit(0)`
  // left the whole suite green while the gate reported success on a file with a
  // real violation in it.
  const repoRoot =
    process.env.RENDER_CONFIG_ROOT ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

  let text: string;
  try {
    text = readFileSync(path.join(repoRoot, RENDER_YAML_PATH), "utf8");
  } catch {
    // Exit 2, not 1, and not 0. This is "nothing was checked", which is a
    // different outcome from "checked and found problems" and must never be
    // mistaken for "checked and found none". The error object is not printed:
    // it carries a filesystem path, and nothing here needs one.
    console.error(
      `check-render-config: could not read ${RENDER_YAML_PATH}.\n` +
        `  NOTHING was checked. This is not a pass.`,
    );
    process.exit(2);
  }

  let violations: Violation[];
  try {
    violations = checkRenderConfig(text);
  } catch (error) {
    console.error(
      `check-render-config: NOTHING was checked.\n` +
        `  ${
          error instanceof BlueprintError
            ? error.message
            : `render.yaml could not be read as a blueprint (${
                error instanceof Error ? error.name : typeof error
              })`
        }`,
    );
    process.exit(2);
  }

  if (violations.length === 0) {
    console.log(
      "check-render-config: shape, routes, value ownership, deploy triggers, scalar quoting, " +
        "database references and immutable fields all OK.\n" +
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
