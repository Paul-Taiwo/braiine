import { describe, expect, it } from "vitest";
import { runOneBrainTransportCase } from "./head_to_head_one_brain.js";

describe.skipIf(!process.env.DATABASE_URL)("One Brain MCP handoff transport", () => {
  it("recovers scoped open work across separate server processes", async () => {
    const { score, observation } = await runOneBrainTransportCase();
    expect(score.separateSessions).toBe(true);
    expect(score.separateActors).toBe(true);
    expect(score.retrievalPassed).toBe(true);
    expect(score.actionCorrect).toBeNull();
    expect(observation.evidenceRefs).toHaveLength(4);
    const context = JSON.parse(observation.receiverContext) as {
      handoff: { brief: string; evidenceRefs: string[] };
    };
    for (const ref of observation.evidenceRefs) {
      expect(observation.receiverContext).toContain(ref);
      expect(context.handoff.brief).toContain(ref);
      expect(context.handoff.evidenceRefs).toContain(ref);
    }
  }, 30_000);

  it("lets a receiver use the fresh MCP session before scoring its answer", async () => {
    let toolWasAvailable = false;
    const { observation, score } = await runOneBrainTransportCase(async ({ client }) => {
      const listed = await client.listTools();
      toolWasAvailable = listed.tools.some((tool) => tool.name === "brain_resume_state");
      return "I need more context before choosing an action.";
    });
    expect(toolWasAvailable).toBe(true);
    expect(observation.agentAnswer).toContain("more context");
    expect(score.retrievalPassed).toBe(true);
    expect(score.actionCorrect).toBe(false);
  }, 30_000);
});
