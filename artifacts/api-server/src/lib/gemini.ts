import { GoogleGenAI } from "@google/genai";
import fs from "fs";
import path from "path";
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

export async function analyzeVideo(videoPath: string): Promise<GeminiReportResult> {
  logger.info({ videoPath }, "Uploading video to Gemini Files API");

  const videoBuffer = fs.readFileSync(videoPath);
  const videoBlob = new Blob([videoBuffer], { type: "video/mp4" });

  const uploadedFile = await ai.files.upload({
    file: videoBlob,
    config: {
      mimeType: "video/mp4",
      displayName: path.basename(videoPath),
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
              mimeType: "video/mp4",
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
