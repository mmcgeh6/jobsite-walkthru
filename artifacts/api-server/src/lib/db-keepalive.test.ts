import net from "node:net";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDatabasePool,
  DB_KEEPALIVE_INITIAL_DELAY_MS,
  STATEMENT_TIMEOUT_MS,
} from "@workspace/db";
import type { DatabasePoolClient } from "@workspace/db";

/**
 * WHAT A DEAD SOCKET DOES TO THIS POOL, DRIVEN THROUGH THE REAL DRIVER.
 *
 * WHY A FAKE POSTGRES RATHER THAN A MOCK. Every claim here is about `pg` and
 * `pg-pool` behaviour: which listener is attached during a checkout, which is
 * attached after it, whether an in-flight query settles when the peer vanishes,
 * and whether the corpse is handed to the next borrower. A mock of the driver
 * would assert the belief that produced the bug.
 *
 * THE TWO DEATHS ARE DIFFERENT AND BOTH ARE REAL. A clean FIN takes `pg`'s
 * `end` path and produces the bare, code-less `Connection terminated
 * unexpectedly`. A reset, and a keepalive giving up, take `_handleErrorEvent`
 * with a CODED system error. Both end in `emit('error')` on a client that
 * pg-pool has stripped of its idle listener, so both are fatal without the
 * arming.
 *
 * WHAT THIS CANNOT DO is wait out a real keepalive: the timers are the
 * kernel's, and a test that took forty seconds is a test nobody runs. The
 * forwarding check proves the option reaches the socket, the version pin below
 * covers the part of the arithmetic that is libuv's, and the derivation of the
 * number lives in `database-bounds.test.ts`.
 *
 * Plaintext is representative of production TLS: `pg` calls `setKeepAlive` in
 * the RAW socket's `connect` listener, before the SSL branch, and the upgrade
 * wraps that same descriptor rather than replacing it.
 */

function message(type: string, payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeInt32BE(4 + payload.length, 1);
  return Buffer.concat([head, payload]);
}

/** 'R' AuthenticationOk then 'Z' ReadyForQuery(idle): enough to reach ready. */
function greeting(): Buffer {
  const ok = Buffer.alloc(4);
  ok.writeInt32BE(0, 0);
  return Buffer.concat([
    message("R", ok),
    message("Z", Buffer.from("I", "latin1")),
  ]);
}

/** CommandComplete + ReadyForQuery. No rows: callers here need it to SETTLE. */
function emptyResult(): Buffer {
  return Buffer.concat([
    message("C", Buffer.from("SELECT 0\0", "latin1")),
    message("Z", Buffer.from("I", "latin1")),
  ]);
}

type Death = "fin" | "reset" | "answer";

interface FakePostgres {
  port: number;
  /** Decides, per statement, how the server treats it. */
  behaviour: (statement: string) => Death;
  /** The startup parameters the driver actually put on the wire. */
  startup: Record<string, string>;
  connections: number;
  /** A message type this fake does not implement, if one ever arrives. */
  unsupported: string | null;
  close: () => Promise<void>;
}

/**
 * FRAMED PROPERLY RATHER THAN BY LUCK. An earlier version greeted on the first
 * `data` event and read `chunk[0]` as the message type, which is only correct
 * while TCP happens to deliver one message per chunk. It survived every run
 * measured, and that is exactly the kind of thing that starts failing on a
 * loaded CI box and gets blamed on the code under test. Length prefixes are in
 * the protocol; this reads them.
 *
 * It also refuses loudly what it does not implement. The extended protocol
 * (`pool.query` WITH parameter values) would otherwise get no reply at all and
 * hang for the full twenty second budget, reported as a timeout rather than as
 * an unimplemented message.
 */
async function startFakePostgres(): Promise<FakePostgres> {
  const state = {
    behaviour: (() => "answer") as (statement: string) => Death,
    startup: {} as Record<string, string>,
    connections: 0,
    unsupported: null as string | null,
  };

  const server = net.createServer((socket) => {
    state.connections += 1;
    let buffered = Buffer.alloc(0);
    let greeted = false;

    // A reset we caused ourselves comes back at us; nothing to do with it.
    socket.on("error", () => {});

    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);

      for (;;) {
        if (!greeted) {
          // The startup packet is the one message with no type byte.
          if (buffered.length < 4) return;
          const length = buffered.readInt32BE(0);
          if (buffered.length < length) return;

          const payload = buffered.subarray(8, length - 1);
          const parts = payload.toString("utf8").split("\0");
          for (let i = 0; i + 1 < parts.length; i += 2) {
            const key = parts[i];
            const value = parts[i + 1];
            if (key !== undefined && value !== undefined && key !== "") {
              state.startup[key] = value;
            }
          }

          buffered = buffered.subarray(length);
          greeted = true;
          socket.write(greeting());
          continue;
        }

        if (buffered.length < 5) return;
        const type = String.fromCharCode(buffered[0] as number);
        const length = buffered.readInt32BE(1);
        if (buffered.length < length + 1) return;
        const body = buffered.subarray(5, length + 1);
        buffered = buffered.subarray(length + 1);

        if (type === "X") {
          socket.end();
          return;
        }

        if (type !== "Q") {
          state.unsupported = type;
          socket.destroy(
            new Error(`fake postgres does not implement message '${type}'`),
          );
          return;
        }

        const statement = body.toString("utf8").replace(/\0$/, "");
        const death = state.behaviour(statement);

        if (death === "fin") {
          socket.end();
          return;
        }
        if (death === "reset") {
          socket.resetAndDestroy();
          return;
        }
        socket.write(emptyResult());
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("fake postgres did not bind a port");
  }

  return {
    port: address.port,
    get behaviour() {
      return state.behaviour;
    },
    set behaviour(next: (statement: string) => Death) {
      state.behaviour = next;
    },
    get startup() {
      return state.startup;
    },
    get connections() {
      return state.connections;
    },
    get unsupported() {
      return state.unsupported;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

/**
 * TEARDOWN HAS TO SURVIVE A FAILING ASSERTION, which an earlier version did
 * not. `pool.end()` never resolves while a client is checked out, so an
 * assertion failing before its `release()` turned one clear failure into a
 * hook timeout attributed to whichever test ran last. Checkouts are tracked
 * and released here instead of at the end of each test.
 */
const openPools: Array<ReturnType<typeof createDatabasePool>> = [];
const openServers: FakePostgres[] = [];
const checkedOut: DatabasePoolClient[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of checkedOut.splice(0)) {
    try {
      client.release(new Error("released by teardown"));
    } catch {
      // Already released by the test. Releasing twice throws; that is fine.
    }
  }
  await Promise.all(openPools.splice(0).map((p) => p.end().catch(() => {})));
  await Promise.all(
    openServers.splice(0).map((s) => s.close().catch(() => {})),
  );
});

async function poolAgainstFake(): Promise<{
  server: FakePostgres;
  pool: ReturnType<typeof createDatabasePool>;
}> {
  const server = await startFakePostgres();
  openServers.push(server);
  const pool = createDatabasePool(
    `postgres://u:p@127.0.0.1:${server.port}/fake`,
  );
  openPools.push(pool);
  return { server, pool };
}

async function checkout(
  pool: ReturnType<typeof createDatabasePool>,
): Promise<DatabasePoolClient> {
  const client = await pool.connect();
  checkedOut.push(client);
  return client;
}

describe("the pool's connections", () => {
  /**
   * THE OPTION HAS TO REACH THE SOCKET, and reading it back off
   * `pool.options` cannot show that: exporting a number and having `pg` call
   * `setKeepAlive` with it are two separate acts. This spies on the socket
   * prototype and drives a real connection through the installed driver, so a
   * version of `pg` that stopped forwarding the option fails here rather than
   * in production nine months later.
   */
  it("carry the keepalive the pool was built with, as far as the socket", async () => {
    const setKeepAlive = vi.spyOn(net.Socket.prototype, "setKeepAlive");
    const { pool } = await poolAgainstFake();

    await pool.query("select 1");

    expect(setKeepAlive).toHaveBeenCalledTimes(1);
    expect(setKeepAlive).toHaveBeenCalledWith(
      true,
      DB_KEEPALIVE_INITIAL_DELAY_MS,
    );
  });

  /**
   * THE PART OF THE ARITHMETIC THAT IS NOT OURS. Detection is the delay plus
   * ten seconds only because libuv pins `TCP_KEEPINTVL` to one and
   * `TCP_KEEPCNT` to ten; on the kernel's own defaults the same delay would
   * take about 705 seconds, nearly eight times the window
   * `database-bounds.test.ts` proves it fits inside, and every assertion there
   * would stay green.
   *
   * Nothing here can read those two socket options back, so this pins the
   * version they were read in, the same way `gemini.test.ts` pins an SDK whose
   * behaviour it cannot test. A Node bump moves this, and moving it means
   * re-reading `uv__tcp_keepalive` before changing the number.
   */
  it("rest on a libuv whose probe train was actually read", () => {
    expect(process.versions.uv).toBe("1.51.0");
  });

  /**
   * THE CRASH THIS PAIR EXISTS TO PREVENT, on the population that was exposed:
   * a client checked out with `connect()`, which is what the query builder
   * does for every transaction. pg-pool strips its idle listener on the way
   * out, `pg` emits `error` on the client when the socket dies, and an emit
   * with no listener THROWS out of a socket event handler, where nothing can
   * catch it.
   *
   * A reset rather than a FIN because that is the shape a keepalive giving up
   * produces: a coded system error through `_handleErrorEvent`.
   */
  it("survive a reset while checked out, and report it as a rejected query", async () => {
    const { server, pool } = await poolAgainstFake();
    server.behaviour = () => "reset";

    const client = await checkout(pool);

    // THREE ASSERTIONS FOR ONE PROPERTY, and the third is why the first two
    // are not enough.
    //
    // Killing the socket for real is the honest exercise, but it ASSERTS
    // nothing about survival: with the arming removed, the throw comes out of
    // a socket event handler, vitest files it under "Unhandled Errors" and
    // fails the RUN with exit 1 while still counting every test in this file
    // as passed. Measured, by building that mutant.
    //
    // So the property is named directly: an `error` emit with no listener
    // throws. And then named AGAIN afterwards, because a probe emit CONSUMES
    // the listener if somebody writes `once` instead of `on`, which was also
    // measured as a survivor of the first two lines alone.
    expect(client.listenerCount("error")).toBeGreaterThan(0);
    expect(() => client.emit("error", new Error("probe"))).not.toThrow();
    expect(client.listenerCount("error")).toBeGreaterThan(0);

    const err = await client.query("select 1").then(
      () => null,
      (e: NodeJS.ErrnoException) => e,
    );

    expect(err).not.toBeNull();
    expect(err?.code).toBe("ECONNRESET");
  });

  /**
   * The other death, and the one reachable today without any keepalive: a
   * clean FIN, which is what a database restart sends to every connection at
   * once. `pg` turns it into a bare error carrying NO code, through a
   * different path that reaches the same fatal emit.
   */
  it("survive a clean close while checked out", async () => {
    const { server, pool } = await poolAgainstFake();
    server.behaviour = () => "fin";

    const client = await checkout(pool);
    const err = await client.query("select 1").then(
      () => null,
      (e: NodeJS.ErrnoException) => e,
    );

    expect(err).not.toBeNull();
    expect(err?.code).toBeUndefined();
    expect(err?.message).toContain("Connection terminated");
  });

  /**
   * WHAT THE RUNNER ACTUALLY SEES, which is not what the socket raised.
   *
   * The query builder's `transaction` rolls back inside its own catch, and on
   * a dead connection that rollback rejects FIRST, so its error REPLACES the
   * one that killed the socket. Neither `ECONNRESET` nor `Connection
   * terminated` survives anywhere in the chain. That is worth a test rather
   * than a comment for two reasons: it is the population the pool's docblock
   * names as the exposed one, and it is why the arming logs the real error
   * itself. Without that log the only record of a wedge would be a rollback
   * that failed, which says nothing about why.
   *
   * The outcome is unaffected, and that is asserted too: neither error is a
   * SQLSTATE, so the classifier names neither and the runner requeues.
   */
  it("report a transaction's death as the rollback that could not run", async () => {
    const { server, pool } = await poolAgainstFake();
    server.behaviour = (statement) =>
      statement.toLowerCase().startsWith("select") ? "reset" : "answer";

    const db = drizzle(pool);
    const err = await db
      .transaction(async (tx) => {
        await tx.execute(sql`select 1`);
      })
      .then(
        () => null,
        (e: Error) => e,
      );

    expect(err).not.toBeNull();
    expect(err?.message).toContain("rollback");

    const chain: string[] = [];
    for (
      let cause: unknown = err;
      cause instanceof Error;
      cause = (cause as { cause?: unknown }).cause
    ) {
      chain.push(cause.message);
    }
    expect(chain.join(" | ")).not.toContain("ECONNRESET");
  });

  /**
   * THE CORPSE MUST NOT BE HANDED TO THE NEXT BORROWER, which is the half of
   * this that a caller cannot see. Proved by the fake counting connections: a
   * second one had to be opened, so the first was not reused.
   */
  it("are replaced rather than reused after one dies", async () => {
    const { server, pool } = await poolAgainstFake();
    server.behaviour = () => "reset";

    const dying = await checkout(pool);
    const err = await dying.query("select 1").catch((e: Error) => e);
    dying.release(err instanceof Error ? err : undefined);

    server.behaviour = () => "answer";
    await pool.query("select 1");

    expect(server.connections).toBe(2);
    expect(pool.idleCount).toBe(1);
  });

  /**
   * THE LISTENER IS SWAPPED BACK, NOT JUST REMOVED, and the second assertion
   * here is the one that matters.
   *
   * pg-pool re-attaches its OWN idle listener before it emits `release`, so a
   * disarm written as `removeAllListeners("error")` passes every check taken
   * during a checkout and silently strips it. An idle client dying then emits
   * with nothing listening, which is the crash this change exists to remove,
   * one population over, and `pool.on("error")` never fires either because
   * that idle listener is the only thing that re-emits it. Measured as a
   * survivor of every other test in this file.
   */
  it("hold exactly one error listener, in checkout and out of it", async () => {
    const { pool } = await poolAgainstFake();

    let client = await pool.connect();
    const armed = client.listenerCount("error");
    expect(armed).toBe(1);
    client.release();
    expect(client.listenerCount("error")).toBe(1);

    for (let i = 0; i < 3; i += 1) {
      client = await pool.connect();
      expect(client.listenerCount("error")).toBe(armed);
      client.release();
      expect(client.listenerCount("error")).toBe(1);
    }
  });

  /**
   * THE STATEMENT BOUND HAS TO TRAVEL, and this is the only place that can
   * show it does. `pg` puts it in the STARTUP packet and tests it for
   * truthiness first, so a zero or a NaN is silently not sent and the server
   * keeps its default of no limit at all: the pool works, every query
   * succeeds, and the bound is simply absent. Reading `pool.options` back
   * cannot tell those apart, which is what an earlier version of this test did
   * while claiming otherwise. This reads what the fake was actually handed.
   */
  it("declare the statement bound in the startup packet itself", async () => {
    const { server, pool } = await poolAgainstFake();

    await pool.query("select 1");

    expect(server.startup["statement_timeout"]).toBe(
      String(STATEMENT_TIMEOUT_MS),
    );
    expect(server.unsupported).toBeNull();
  });
});
