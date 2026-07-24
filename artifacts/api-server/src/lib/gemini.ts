import { GoogleGenAI } from "@google/genai";
import fs from "fs";
import { logger } from "./logger";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
if (!GEMINI_API_KEY) {
  throw new Error("GEMINI_API_KEY environment variable is required");
}

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

const SYSTEM_PROMPT = `You are a construction site readiness inspector for a commercial food-service equipment installer. Analyze this narrated walkthrough video. The project manager narrates as they film, pointing at areas and describing what must happen (e.g. 'sheetrock here, needs tape and float', 'no code base on this wall', 'parking lot not finished', 'electrical not tied in'). Treat narration as the primary signal and confirm with what is visible on screen. Look for standard commercial construction readiness items: wall sheetrock/tape/float/code base, flooring poured/sealed/grouted/level, parking lot and delivery access, electrical and plumbing rough-in and final connections, walk-in pit dimensions and clearances, overlapping trades and debris. For every issue the PM calls out, create one finding using the single clearest timestamp where that item appears on screen. Only report what is stated or clearly visible. Do not estimate exact measurements or counts; if a measurement is spoken aloud, quote it as stated.`;

const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    project_name: { type: "string", nullable: true },
    walkthrough_date: { type: "string", nullable: true },
    summary: { type: "string" },
    overall_status: { type: "string", enum: ["NOT READY", "PARTIALLY READY", "READY"] },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "integer" },
          timestamp: { type: "string" },
          title: { type: "string" },
          location: { type: "string" },
          description: { type: "string" },
          status: { type: "string", enum: ["NOT READY", "NEEDS ATTENTION", "READY"] },
          trade: { type: "string", nullable: true },
        },
        required: ["id", "timestamp", "title", "location", "description", "status"],
      },
    },
    action_items_for_gc: {
      type: "array",
      items: { type: "string" },
    },
  },
  required: ["summary", "overall_status", "findings", "action_items_for_gc"],
};

export interface GeminiFinding {
  id: number;
  timestamp: string;
  title: string;
  location: string;
  description: string;
  status: "NOT READY" | "NEEDS ATTENTION" | "READY";
  trade: string | null;
}

export interface GeminiReportResult {
  project_name: string | null;
  walkthrough_date: string | null;
  summary: string;
  overall_status: "NOT READY" | "PARTIALLY READY" | "READY";
  findings: GeminiFinding[];
  action_items_for_gc: string[];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The exact video MIME strings the Gemini API documents as supported, verbatim.
// Source: https://ai.google.dev/gemini-api/docs/video-understanding (checked
// 2026-07-24). Note Gemini uses "video/mov", not "video/quicktime", and does not
// list MKV. This will still drift — correct it from real upload logs when field
// testing (86bb0vkrm) runs.
const SUPPORTED_VIDEO_MIME_TYPES = new Set([
  "video/mp4",
  "video/mpeg",
  "video/mov",
  "video/avi",
  "video/x-flv",
  "video/mpg",
  "video/webm",
  "video/wmv",
  "video/3gpp",
]);

// Browsers report container types with strings Gemini does not use: an iPhone
// .mov arrives as "video/quicktime", an .avi as "video/x-msvideo". Map those to
// Gemini's documented spelling before the supported-set check. The iPhone case
// (quicktime -> mov) is the whole point of this fix — PMs film on phones.
const MIME_ALIASES: Record<string, string> = {
  "video/quicktime": "video/mov",
  "video/x-quicktime": "video/mov",
  "video/x-msvideo": "video/avi",
  "video/x-ms-wmv": "video/wmv",
};

const FALLBACK_VIDEO_MIME_TYPE = "video/mp4";

/**
 * Resolve a browser-supplied video MIME type to one the Gemini API documents as
 * supported. Normalizes known browser aliases to Gemini's spelling; anything
 * unrecognized falls back to video/mp4 rather than failing an upload that works
 * today. The browser value is a hint about intent, not content, so this never
 * throws — if it ever gates a security decision it must be replaced with content
 * sniffing (see plans/004).
 */
export function resolveVideoMimeType(received: string): string {
  // Drop any parameter suffix (e.g. "video/webm; codecs=vp9") — browsers may
  // send one, and it would otherwise miss the supported-set match and fall back.
  const normalized = received.split(";")[0].trim().toLowerCase();
  const resolved = MIME_ALIASES[normalized] ?? normalized;
  if (SUPPORTED_VIDEO_MIME_TYPES.has(resolved)) {
    return resolved;
  }
  logger.warn({ receivedMimeType: received }, "Unrecognized video MIME type, falling back to video/mp4");
  return FALLBACK_VIDEO_MIME_TYPE;
}

// Gemini's file displayName is capacity-limited and the uploader's original
// filename is browser-controlled and unbounded, so clamp it (and cover an empty
// name) before it reaches the API.
const MAX_DISPLAY_NAME_LENGTH = 255;

export function toDisplayName(originalName: string): string {
  const trimmed = originalName.trim();
  if (!trimmed) {
    return "walkthrough-video";
  }
  return trimmed.slice(0, MAX_DISPLAY_NAME_LENGTH);
}

export interface AnalyzeVideoInput {
  /** Absolute path to the uploaded video on local disk. */
  videoPath: string;
  /** MIME type as reported by the upload, e.g. "video/quicktime". */
  mimeType: string;
  /** The uploader's original filename, used only as a Gemini display name. */
  displayName: string;
}

export async function analyzeVideo(input: AnalyzeVideoInput): Promise<GeminiReportResult> {
  const resolvedMimeType = resolveVideoMimeType(input.mimeType);
  logger.info({ videoPath: input.videoPath, mimeType: resolvedMimeType }, "Uploading video to Gemini Files API");

  const videoBuffer = fs.readFileSync(input.videoPath);
  const videoBlob = new Blob([videoBuffer], { type: resolvedMimeType });

  const uploadedFile = await ai.files.upload({
    file: videoBlob,
    config: {
      mimeType: resolvedMimeType,
      displayName: toDisplayName(input.displayName),
    },
  });

  logger.info({ fileName: uploadedFile.name }, "Video uploaded, polling for ACTIVE state");

  const timeoutMs = 10 * 60 * 1000;
  const startTime = Date.now();

  let fileInfo = await ai.files.get({ name: uploadedFile.name! });

  while (fileInfo.state !== "ACTIVE") {
    if (Date.now() - startTime > timeoutMs) {
      throw new Error("Timed out waiting for Gemini file to become ACTIVE");
    }
    if (fileInfo.state === "FAILED") {
      throw new Error("Gemini file processing failed");
    }
    await sleep(3000);
    fileInfo = await ai.files.get({ name: uploadedFile.name! });
    logger.info({ state: fileInfo.state }, "File state");
  }

  logger.info("File is ACTIVE, generating content");

  const response = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: [
      {
        role: "user",
        parts: [
          {
            fileData: {
              fileUri: fileInfo.uri!,
              mimeType: resolvedMimeType,
            },
          },
          { text: SYSTEM_PROMPT },
        ],
      },
    ],
    config: {
      responseMimeType: "application/json",
      responseSchema: RESPONSE_SCHEMA,
    },
  });

  const text = response.text;
  logger.info({ textLength: text?.length }, "Received response from Gemini");

  if (!text) {
    throw new Error("Empty response from Gemini");
  }

  const result = JSON.parse(text) as GeminiReportResult;

  try {
    await ai.files.delete({ name: uploadedFile.name! });
  } catch (err) {
    logger.warn({ err }, "Failed to delete uploaded Gemini file");
  }

  return result;
}
