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

function waitForPort(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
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
  it("builds and boots dist/index.mjs to a listening socket", async () => {
    await execFileAsync("node", ["build.mjs"], { cwd: artifactDir });

    const port = 20000 + Math.floor(Math.random() * 20000);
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
    const died = new Promise<never>((_, reject) => {
      child.on("exit", (code) =>
        reject(
          new Error(
            `bundle exited before listening (code ${code}):\n${output}`,
          ),
        ),
      );
    });
    try {
      await Promise.race([waitForPort(port, 30000), died]);
    } finally {
      child.removeAllListeners("exit");
      child.kill("SIGKILL");
    }
  }, 90000);
});
