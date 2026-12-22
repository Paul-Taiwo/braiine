import type { McpToolName } from "@one-brain/contracts";

const STORAGE_TOOLS = new Set<McpToolName>([
  "brain_skills_available",
  "brain_skill_read",
  "brain_skill_file",
  "brain_artifact_list",
  "brain_artifact_read"
]);

export function extractionAvailable(): boolean {
  return Boolean(process.env.OPENAI_API_KEY) && process.env.ONE_BRAIN_EXTRACTION !== "off";
}

export function storageAvailable(): boolean {
  return Boolean(process.env.STORAGE_BUCKET);
}

export function isToolAvailable(name: McpToolName): boolean {
  if (name === "brain_ingest_text") return extractionAvailable();
  if (STORAGE_TOOLS.has(name)) return storageAvailable();
  return true;
}
