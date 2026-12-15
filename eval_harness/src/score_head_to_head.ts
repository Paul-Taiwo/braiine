import fs from "node:fs/promises";
import { scoreHandoff, type HandoffObservation } from "./head_to_head.js";

const inputPath = process.argv[2];
if (!inputPath) {
  process.stderr.write("Usage: tsx score_head_to_head.ts <observation.json>\n");
  process.exitCode = 2;
} else {
  const observation = JSON.parse(await fs.readFile(inputPath, "utf8")) as HandoffObservation;
  process.stdout.write(`${JSON.stringify(scoreHandoff(observation), null, 2)}\n`);
}
