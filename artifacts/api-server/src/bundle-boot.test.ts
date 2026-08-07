import { describe, expect, it } from "vitest";
import { execFile, spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const artifactDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/** The deploy artifact must BOOT, not just typecheck: every other test runs
 * vitest against src/*.ts through pnpm's symlinks, so a bundle-only failure
 * ships green. That exact class hit this branch — bundling @sentry/node with
 * @opentelemetry/* externalized made dist/index.mjs die at module-link time,
 * with 527 tests passing. (red team, verified by execution)
 *
 * The DATABASE_URL points nowhere on purpose: the pg Pool connects lazily,
 * and the boot-path DB work (reconcile/sweep/audit) catches its own errors
 * after listen(). Booting to a listening socket is the contract. */

/** Reserve an ephemeral port the OS says is free, then release it for the
 * child. A blind random pick can collide with a listener already on the
 * machine, which would make the probe below a FALSE PASS. (coderabbit) */
function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address === "object") {
        const { port } = address;
        server.close(() => resolve(port));
      } else {
        server.close(() => reject(new Error("no address from reserver")));
      }
    });
    server.on("error", reject);
  });
}

function waitForPort(
  port: number,
  timeoutMs: number,
  stopped: { value: boolean },
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      // No further probes once the child died — the race below already
      // rejected, and a retry loop outliving it could hit an unrelated
      // process that grabbed the port. (coderabbit)
      if (stopped.value) return;
      const socket = net.connect({ port, host: "127.0.0.1" }, () => {
        socket.end();
        resolve();
      });
      socket.on("error", () => {
        socket.destroy();
        if (Date.now() > deadline) {
          reject(new Error(`port ${port} never answered`));
        } else {
          setTimeout(attempt, 500);
        }
      });
    };
    attempt();
  });
}

describe("bundle boot smoke", () => {
  // Fits the repo's 20s test-timeout guideline: measured 4.8s end to end
  // (build ~3s + boot ~1.5s); no raised timeout, no slow-test carve-out.
  it("builds and boots dist/index.mjs to a listening socket", async () => {
    await execFileAsync("node", ["build.mjs"], { cwd: artifactDir });

    const port = await reservePort();
    const child = spawn("node", ["dist/index.mjs"], {
      cwd: artifactDir,
      env: {
        ...process.env,
        PORT: String(port),
        DATABASE_URL: "postgresql://smoke:smoke@127.0.0.1:9/smoke",
        SENTRY_DSN: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const stopped = { value: false };
    const died = new Promise<never>((_, reject) => {
      child.on("exit", (code) => {
        stopped.value = true;
        reject(
          new Error(
            `bundle exited before listening (code ${code}):\n${output}`,
          ),
        );
      });
    });
    try {
      await Promise.race([waitForPort(port, 15000, stopped), died]);
    } finally {
      stopped.value = true;
      child.removeAllListeners("exit");
      child.kill("SIGKILL");
    }
  });
});
