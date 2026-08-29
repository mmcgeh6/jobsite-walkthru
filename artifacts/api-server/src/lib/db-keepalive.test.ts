import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDatabasePool,
  DB_KEEPALIVE_INITIAL_DELAY_MS,
  STATEMENT_TIMEOUT_MS,
} from "@workspace/db";

/**
 * WHAT A DEAD SOCKET DOES TO THIS POOL, DRIVEN THROUGH THE REAL DRIVER.
 *
 * WHY A FAKE POSTGRES RATHER THAN A MOCK. Every claim here is about `pg` and
 * `pg-pool` behaviour: which listener is attached during a checkout, whether
 * an in-flight query settles when the peer vanishes, and whether the corpse is
 * handed to the next borrower. A mock of the driver would assert the belief
 * that produced the bug. This speaks enough of the wire protocol to get a real
 * `pg` client to `ready`, and then kills the connection the two ways
 * production kills it.
 *
 * THE TWO DEATHS ARE DIFFERENT AND BOTH ARE REAL, which an earlier design got
 * wrong by testing only one. A clean FIN takes `pg`'s `end` path and produces
 * the bare, code-less `Connection terminated unexpectedly`. A reset, and a
 * keepalive giving up, take `_handleErrorEvent` with a CODED system error.
 * Both end in `emit('error')` on a client that pg-pool has stripped of its
 * idle listener, so both are fatal without the pool's arming.
 *
 * WHAT THIS CANNOT DO is wait out a real keepalive: the timers are the
 * kernel's, and a test that took forty seconds is a test nobody runs. The
 * forwarding check proves the option reaches the socket; the OS is trusted to
 * honour a socket option, and the derivation of the number lives in
 * `database-bounds.test.ts` and the pool's own docblock.
 *
 * Plaintext is representative of production TLS here: `pg` calls
 * `setKeepAlive` in the raw socket's `connect` listener, before any upgrade,
 * and the TLS upgrade wraps that same descriptor rather than replacing it.
 */

/** 'R' AuthenticationOk, then 'Z' ReadyForQuery(idle): enough to reach ready. */
function greeting(): Buffer {
  const auth = Buffer.alloc(9);
  auth.write("R", 0, "latin1");
  auth.writeInt32BE(8, 1);
  auth.writeInt32BE(0, 5);

  const ready = Buffer.alloc(6);
  ready.write("Z", 0, "latin1");
  ready.writeInt32BE(5, 1);
  ready.write("I", 5, "latin1");

  return Buffer.concat([auth, ready]);
}

type Death = "fin" | "reset" | "answer";

interface FakePostgres {
  port: number;
  /** How the server treats the NEXT query it receives. */
  onQuery: Death;
  connections: number;
  close: () => Promise<void>;
}

/**
 * Accepts, completes the handshake, and then does one of three things with the
 * first query on each connection. It counts connections because "the corpse
 * was not handed back" is only proved by a SECOND connection being opened.
 */
async function startFakePostgres(): Promise<FakePostgres> {
  const state = { onQuery: "answer" as Death, connections: 0 };

  const server = net.createServer((socket) => {
    state.connections += 1;
    let greeted = false;

    socket.on("error", () => {
      // A reset we caused ourselves comes back at us; nothing to do.
    });

    socket.on("data", (chunk) => {
      if (!greeted) {
        // The startup packet has no type byte. Anything after it does.
        greeted = true;
        socket.write(greeting());
        return;
      }

      if (chunk[0] !== "Q".charCodeAt(0)) return;

      if (state.onQuery === "fin") {
        socket.end();
        return;
      }
      if (state.onQuery === "reset") {
        socket.resetAndDestroy();
        return;
      }

      // CommandComplete + ReadyForQuery. No rows: the callers here only need
      // the query to SETTLE, and an empty result settles it.
      const tag = Buffer.from("SELECT 0\0", "latin1");
      const complete = Buffer.alloc(5 + tag.length);
      complete.write("C", 0, "latin1");
      complete.writeInt32BE(4 + tag.length, 1);
      tag.copy(complete, 5);

      const ready = Buffer.alloc(6);
      ready.write("Z", 0, "latin1");
      ready.writeInt32BE(5, 1);
      ready.write("I", 5, "latin1");

      socket.write(Buffer.concat([complete, ready]));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("fake postgres did not bind a port");
  }

  return {
    port: address.port,
    get onQuery() {
      return state.onQuery;
    },
    set onQuery(next: Death) {
      state.onQuery = next;
    },
    get connections() {
      return state.connections;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

/**
 * Every test builds its own server and pool and tears both down here. A leaked
 * handle does not fail a test, it hangs the worker until the file's budget
 * expires, and then reports as the wrong test timing out.
 */
const openPools: Array<{ end: () => Promise<void> }> = [];
const openServers: FakePostgres[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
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

describe("the pool's connections", () => {
  /**
   * THE OPTION HAS TO REACH THE SOCKET, and reading it back off
   * `pool.options` cannot show that: exporting a number and having `pg` call
   * `setKeepAlive` with it are two separate acts. This spies on the socket
   * prototype and drives a real connection through the installed driver, so a
   * version of `pg` that stopped forwarding the option would fail here rather
   * than in production nine months later.
   */
  it("carry the keepalive the pool was built with, as far as the socket", async () => {
    const setKeepAlive = vi.spyOn(net.Socket.prototype, "setKeepAlive");
    const { pool } = await poolAgainstFake();

    await pool.query("select 1");

    expect(setKeepAlive).toHaveBeenCalledWith(
      true,
      DB_KEEPALIVE_INITIAL_DELAY_MS,
    );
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
    server.onQuery = "reset";

    const client = await pool.connect();

    // BOTH OF THESE, and the second one is why the first is not enough.
    //
    // Killing the socket for real is the honest exercise, but it does not
    // ASSERT anything about survival: when the arming is removed, the throw
    // comes out of a socket event handler, vitest reports it under "Unhandled
    // Errors" and fails the RUN with exit 1 while still counting all six tests
    // as passed. Measured, by building that mutant with this line deleted. A
    // battery reading test counts, or anyone reading the summary line, would
    // call that a survivor.
    //
    // So the property is named directly as well. It is exactly the one that
    // makes a dead socket survivable: an `error` emit with no listener throws.
    expect(client.listenerCount("error")).toBeGreaterThan(0);
    expect(() => client.emit("error", new Error("probe"))).not.toThrow();

    const err = await client.query("select 1").then(
      () => null,
      (e: NodeJS.ErrnoException) => e,
    );

    expect(err).not.toBeNull();
    expect(err?.code).toBe("ECONNRESET");
    client.release(err ?? undefined);
  });

  /**
   * The other death, and the one reachable today without any keepalive: a
   * clean FIN, which is what a database restart sends to every connection at
   * once. `pg` turns it into a bare error carrying NO code, through a
   * different path that reaches the same fatal emit.
   */
  it("survive a clean close while checked out", async () => {
    const { server, pool } = await poolAgainstFake();
    server.onQuery = "fin";

    const client = await pool.connect();
    const err = await client.query("select 1").then(
      () => null,
      (e: NodeJS.ErrnoException) => e,
    );

    expect(err).not.toBeNull();
    expect(err?.code).toBeUndefined();
    expect(err?.message).toContain("Connection terminated");
    client.release(err ?? undefined);
  });

  /**
   * THE CORPSE MUST NOT BE HANDED TO THE NEXT BORROWER, which is the half of
   * this that a caller cannot see. Proved by the fake counting connections: a
   * second one had to be opened, so the first was not reused.
   */
  it("are replaced rather than reused after one dies", async () => {
    const { server, pool } = await poolAgainstFake();
    server.onQuery = "reset";

    const dying = await pool.connect();
    const err = await dying.query("select 1").catch((e: Error) => e);
    dying.release(err instanceof Error ? err : undefined);

    server.onQuery = "answer";
    await pool.query("select 1");

    expect(server.connections).toBe(2);
    expect(pool.idleCount).toBe(1);
  });

  /**
   * THE LISTENER IS REMOVED AGAIN ON RELEASE, so a client that cycles through
   * the pool for the life of the process does not accumulate one per checkout.
   * A leak here is invisible until Node warns at eleven, and by then the
   * warning names a line that is fine.
   */
  it("do not accumulate a listener per checkout", async () => {
    const { pool } = await poolAgainstFake();

    let client = await pool.connect();
    const armed = client.listenerCount("error");
    client.release();

    for (let i = 0; i < 3; i += 1) {
      client = await pool.connect();
      expect(client.listenerCount("error")).toBe(armed);
      client.release();
    }
  });

  /**
   * The bound that is NOT this file's subject, asserted here only because this
   * is the one place a pool is built and actually connected: the statement
   * timeout rides the startup packet, so a pool built by the factory carries
   * it to a real server rather than merely declaring it.
   */
  it("are built with the statement bound as well", async () => {
    const { pool } = await poolAgainstFake();
    expect(pool.options.statement_timeout).toBe(STATEMENT_TIMEOUT_MS);
  });
});
