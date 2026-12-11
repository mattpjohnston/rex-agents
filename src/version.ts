import { readFileSync } from "node:fs";
import { isRecord } from "./types.ts";

function readPackageVersion(): string {
  const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || typeof parsed.version !== "string" || !parsed.version.trim()) {
    throw new Error("Invalid package.json: missing version");
  }
  return parsed.version.trim();
}

export const PACKAGE_VERSION = readPackageVersion();
