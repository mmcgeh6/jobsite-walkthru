import { readFileSync } from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAX_WALKTHROUGH_BYTES } from "@workspace/video-upload";
import {
  MIN_UPLOAD_BITS_PER_SECOND,
  UPLOAD_REQUEST_TIMEOUT_MS,
  applyServerTimeouts,
} from "./server-timeouts";

describe("the total-request bound", () => {
  it("lets a full-size walkthrough arrive over the floor link, and exceeds the headers bound", () => {
    const seconds = (MAX_WALKTHROUGH_BYTES * 8) / MIN_UPLOAD_BITS_PER_SECOND;
    expect(UPLOAD_REQUEST_TIMEOUT_MS).toBeGreaterThanOrEqual(seconds * 1000);
    // Node's default was the defect: five minutes for a body that can need
    // fourteen. The bound must be well above it, not merely different.
    expect(UPLOAD_REQUEST_TIMEOUT_MS).toBeGreaterThan(300_000 * 2);
    const server = http.createServer();
    applyServerTimeouts(server);
    expect(server.requestTimeout).toBe(UPLOAD_REQUEST_TIMEOUT_MS);
    expect(server.requestTimeout).toBeGreaterThan(server.headersTimeout);
    server.close();
  });

  it("is applied to the server index.ts starts", () => {
    // A source scan, because nothing in this package can start the real
    // server: index.ts reads PORT and opens the pool at import. The default
    // is what production ran on until 2026-09-04, silently.
    const source = readFileSync(
      fileURLToPath(new URL("../index.ts", import.meta.url)),
      "utf8",
    );
    expect(source).toMatch(/applyServerTimeouts\(\s*server\s*\)/);
    expect(source).toMatch(/const server = app\.listen\(/);
  });
});
