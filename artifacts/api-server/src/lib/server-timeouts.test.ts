import { readFileSync } from "node:fs";
import http from "node:http";
import { fileURLToPath } from "node:url";
import express from "express";
import { describe, expect, it } from "vitest";
import { MAX_WALKTHROUGH_BYTES } from "@workspace/video-upload";
import {
  MIN_UPLOAD_BITS_PER_SECOND,
  UPLOAD_REQUEST_TIMEOUT_MS,
  UPLOAD_TIMEOUT_MARGIN_MS,
  startServer,
} from "./server-timeouts";

describe("the total-request bound", () => {
  it("lets a full-size walkthrough arrive over the floor link, and exceeds the headers bound", async () => {
    const seconds = (MAX_WALKTHROUGH_BYTES * 8) / MIN_UPLOAD_BITS_PER_SECOND;
    // Strictly above the transfer time: the framing around the video and
    // the check interval both land on top of it.
    expect(UPLOAD_REQUEST_TIMEOUT_MS).toBeGreaterThan(seconds * 1000);
    expect(UPLOAD_REQUEST_TIMEOUT_MS - seconds * 1000).toBeGreaterThanOrEqual(
      UPLOAD_TIMEOUT_MARGIN_MS,
    );
    expect(UPLOAD_TIMEOUT_MARGIN_MS).toBeGreaterThanOrEqual(30_000);
    // Node's default was the defect: five minutes for a body that can need
    // fourteen. The bound must be well above it, not merely different.
    expect(UPLOAD_REQUEST_TIMEOUT_MS).toBeGreaterThan(300_000 * 2);

    // A REAL server, on a real port, because the value is read from it:
    // a scan of the source could be satisfied by a commented-out line.
    const server = await new Promise<http.Server>((resolve) => {
      const s = startServer(express(), 0, () => resolve(s));
    });
    try {
      expect(server.requestTimeout).toBe(UPLOAD_REQUEST_TIMEOUT_MS);
      expect(server.requestTimeout).toBeGreaterThan(server.headersTimeout);
      expect(server.requestTimeout).toBeGreaterThan(
        http.createServer().requestTimeout,
      );
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("is the only way index.ts listens", () => {
    // A source scan, with comments stripped first so a commented-out call
    // cannot satisfy it, because nothing in this package can start the real
    // server: index.ts reads PORT and opens the pool at import.
    const source = readFileSync(
      fileURLToPath(new URL("../index.ts", import.meta.url)),
      "utf8",
    )
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(source).toMatch(/^const server = startServer\(/m);
    expect(source).not.toMatch(/app\.listen\(/);
  });
});
