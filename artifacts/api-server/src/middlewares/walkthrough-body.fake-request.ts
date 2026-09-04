import { EventEmitter } from "node:events";
import type { Request } from "express";
import { vi } from "vitest";

/** A request as the walkthrough body middleware sees it, for the unit tests. */
export const MULTIPART = "multipart/form-data; boundary=x";

export function fakeRequest(
  headers: Record<string, string> = { "content-type": MULTIPART },
  userId?: number,
  file?: object,
) {
  const req = Object.assign(new EventEmitter(), {
    headers,
    is: (type: string) =>
      (headers["content-type"] ?? "").startsWith(type) ? type : false,
    user:
      userId === undefined ? undefined : { id: userId, email: "", name: "" },
    file,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  return req as unknown as Request &
    EventEmitter & { log: { info: ReturnType<typeof vi.fn> } };
}
