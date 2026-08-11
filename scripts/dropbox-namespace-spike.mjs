#!/usr/bin/env node
/**
 * Spike 86bb8k2c4: prove which Dropbox namespace a bare path actually lands in.
 *
 * ANSWERED on 2026-08-11, against the real account. Kept runnable because it is
 * the cheapest way to re-confirm the connection after any credential or folder
 * change, and because the answer below is a fact about someone else's account
 * rather than about this code.
 *
 *   root_namespace_id and home_namespace_id DIFFER, so the account has a team
 *   space separate from the member's own files.
 *
 *   The configured folder resolves WITH the Dropbox-API-Path-Root header and
 *   answers path/not_found without it. A sentinel was written, read back and
 *   deleted, so the app can reach the folder and has full access.
 *
 * The client now derives that header from the account rather than being told
 * it; see resolvePathRoot in artifacts/api-server/src/lib/dropbox-client.ts.
 *
 * ONE TRAP, hit on the first run. DROPBOX_ROOT_FOLDER contains spaces, and
 * sourcing an unquoted value truncates it at the first one. That sent the run
 * against "/_Site Visits", which does not exist, and produced a confident
 * wrong verdict: both lookups failed identically, so the comparison below
 * reported no difference between the namespaces. Quote the value, or run this
 * with `node --env-file=.env`, which parses rather than sources.
 *
 * NOT product code. Nothing imports this, nothing depends on it, and it should
 * be deleted once card 86bb0vkkq ships. It exists to settle one question before
 * a line of the real client is written.
 *
 * THE QUESTION
 *
 * TME is on Dropbox Advanced, which is a team plan. On a team account a path
 * like "/_Site Visits" resolves against the token owner's PERSONAL namespace
 * unless the request carries a Dropbox-API-Path-Root header naming the team
 * root. The confirmed destination is "TME - Houston Sales Folder / _Site
 * Visits", which has the shape of a team folder.
 *
 * If that is true and nothing accounts for it, files/upload returns 200 and the
 * PDF lands somewhere nobody at TME opens. Nothing in the response says so.
 * That is the failure this spike exists to make impossible.
 *
 * Both answers are useful. If the two lookups differ, the header goes into the
 * client. If they do not, the premise was wrong for this account and card
 * 86bb0vkkq gets smaller.
 *
 * RUN
 *
 *   set -a && . ./.env && set +a && node scripts/dropbox-namespace-spike.mjs
 *
 * It uploads one sentinel file and deletes it again. It writes nothing else and
 * reads no report data.
 *
 * SECRETS
 *
 * Reads three variables and prints NONE of them. The only identifying thing it
 * prints is the account email, which is the point (you need to know whose
 * Dropbox you just wrote into).
 */

const APP_KEY = process.env.DROPBOX_APP_KEY;
const APP_SECRET = process.env.DROPBOX_APP_SECRET;
const REFRESH_TOKEN = process.env.DROPBOX_REFRESH_TOKEN;

// NO DEFAULT, and that is the whole point of the trap described above. This
// line used to fall back to "/_Site Visits", so a truncated or absent value did
// not stop the run, it silently redirected it at a folder nobody chose. Both
// lookups then failed for the same uninteresting reason and the script reported
// that the two namespaces behave identically, which is the opposite of the
// truth. A default here cannot be right: the folder belongs to the client.
const ROOT_FOLDER = process.env.DROPBOX_ROOT_FOLDER;

const missing = [
  ["DROPBOX_APP_KEY", APP_KEY],
  ["DROPBOX_APP_SECRET", APP_SECRET],
  ["DROPBOX_REFRESH_TOKEN", REFRESH_TOKEN],
  ["DROPBOX_ROOT_FOLDER", ROOT_FOLDER],
]
  .filter(([, v]) => !v)
  .map(([k]) => k);

if (missing.length > 0) {
  console.error(`Missing: ${missing.join(", ")}`);
  console.error(
    "Put them in .env (gitignored) and re-run. Quote DROPBOX_ROOT_FOLDER: it " +
      "contains spaces, and sourcing an unquoted value truncates it at the first.",
  );
  process.exit(1);
}

const log = (...args) => console.log(...args);
const rule = () => log("-".repeat(72));

/** Short-lived access token via the refresh grant. Never printed. */
async function getAccessToken() {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: REFRESH_TOKEN,
  });
  const res = await fetch("https://api.dropboxapi.com/oauth2/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization:
        "Basic " + Buffer.from(`${APP_KEY}:${APP_SECRET}`).toString("base64"),
    },
    body,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`token exchange failed: ${res.status} ${text}`);
  }
  const json = JSON.parse(text);
  log(`access token acquired, expires_in=${json.expires_in}s`);
  return json.access_token;
}

/**
 * One RPC call. `pathRoot` null means send NO Dropbox-API-Path-Root header,
 * which is the whole comparison this spike is built around.
 */
async function rpc(token, endpoint, payload, pathRoot) {
  const headers = { Authorization: `Bearer ${token}` };
  // Content-Type ONLY when there is a body. Dropbox's no-argument RPC endpoints,
  // and `users/get_current_account` is the one this spike opens with, reject a
  // request that declares application/json and then sends nothing: they answer
  // 400 before the call is even attempted. Sending it unconditionally would make
  // the spike's first probe fail for a reason that has nothing to do with the
  // namespace question it exists to answer.
  if (payload !== null) headers["Content-Type"] = "application/json";
  if (pathRoot) headers["Dropbox-API-Path-Root"] = pathRoot;

  const res = await fetch(`https://api.dropboxapi.com/2/${endpoint}`, {
    method: "POST",
    headers,
    body: payload === null ? null : JSON.stringify(payload),
  });
  const text = await res.text();
  return { ok: res.ok, status: res.status, text };
}

/** Binary upload. The header has to ride on this call too, not just the JSON ones. */
async function upload(token, path, bytes, pathRoot) {
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/octet-stream",
    "Dropbox-API-Arg": JSON.stringify({
      path,
      mode: "overwrite",
      mute: true,
      autorename: false,
    }),
  };
  if (pathRoot) headers["Dropbox-API-Path-Root"] = pathRoot;

  const res = await fetch("https://content.dropboxapi.com/2/files/upload", {
    method: "POST",
    headers,
    body: bytes,
  });
  const text = await res.text();
  return { ok: res.ok, status: res.status, text };
}

function summarise(label, result) {
  if (result.ok) {
    let detail = result.text;
    try {
      const j = JSON.parse(result.text);
      detail = j.path_display ?? j.metadata?.path_display ?? result.text;
    } catch {
      // Leave the raw body; a non-JSON 200 is itself worth seeing.
    }
    log(`  ${label}: OK -> ${detail}`);
  } else {
    log(`  ${label}: ${result.status} ${result.text.slice(0, 300)}`);
  }
  return result;
}

async function main() {
  const token = await getAccessToken();

  rule();
  log("ACCOUNT");
  const acct = await rpc(token, "users/get_current_account", null, null);
  if (!acct.ok) throw new Error(`get_current_account failed: ${acct.text}`);
  const account = JSON.parse(acct.text);

  const rootNs = account.root_info?.root_namespace_id ?? null;
  const homeNs = account.root_info?.home_namespace_id ?? null;

  log(`  email:              ${account.email}`);
  log(`  root_info.tag:      ${account.root_info?.[".tag"] ?? "(none)"}`);
  log(`  root_namespace_id:  ${rootNs ?? "(none)"}`);
  log(`  home_namespace_id:  ${homeNs ?? "(none)"}`);
  log(
    `  NAMESPACES DIFFER:  ${rootNs && homeNs ? String(rootNs !== homeNs).toUpperCase() : "N/A"}`,
  );

  const pathRootHeader = rootNs
    ? JSON.stringify({ ".tag": "root", root: rootNs })
    : null;
  log(
    `  path-root header:   ${pathRootHeader ?? "(cannot build, no root ns)"}`,
  );

  rule();
  log(`RESOLVE "${ROOT_FOLDER}" BOTH WAYS`);
  const withHeader = summarise(
    "with header   ",
    await rpc(
      token,
      "files/get_metadata",
      { path: ROOT_FOLDER },
      pathRootHeader,
    ),
  );
  const withoutHeader = summarise(
    "without header",
    await rpc(token, "files/get_metadata", { path: ROOT_FOLDER }, null),
  );

  const differ =
    withHeader.ok !== withoutHeader.ok ||
    withHeader.text !== withoutHeader.text;
  log(`  LOOKUPS DIFFER:  ${String(differ).toUpperCase()}`);

  rule();
  log("SENTINEL WRITE");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const sentinelPath = `${ROOT_FOLDER}/_spike-86bb8k2c4-${stamp}.txt`;
  const bytes = Buffer.from(
    `Spike 86bb8k2c4. Written by the site visit app to prove which namespace a bare path resolves in. Safe to delete.\n`,
    "utf8",
  );

  const up = summarise(
    "upload        ",
    await upload(token, sentinelPath, bytes, pathRootHeader),
  );

  if (up.ok) {
    summarise(
      "read back     ",
      await rpc(
        token,
        "files/get_metadata",
        { path: sentinelPath },
        pathRootHeader,
      ),
    );
    log("");
    log(`  >>> LOOK IN DROPBOX NOW: ${sentinelPath}`);
    log("  >>> Confirm a human at TME can see it, then press enter to delete.");
    await new Promise((resolve) => {
      process.stdin.once("data", resolve);
      process.stdin.resume();
    });
    summarise(
      "delete        ",
      await rpc(
        token,
        "files/delete_v2",
        { path: sentinelPath },
        pathRootHeader,
      ),
    );
  }

  rule();
  log("VERDICT FOR THE CARD");
  log(`  namespaces differ:      ${rootNs !== homeNs}`);
  log(`  lookups differ:         ${differ}`);
  log(
    `  path-root header needed: ${rootNs !== homeNs || differ ? "YES" : "probably NOT"}`,
  );
  if (pathRootHeader) log(`  header value: ${pathRootHeader}`);
  process.exit(0);
}

main().catch((err) => {
  console.error("SPIKE FAILED:", err.message);
  process.exit(1);
});
