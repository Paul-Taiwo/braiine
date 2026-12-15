// Session tracker — monitors call patterns within a single MCP connection and
// returns lightweight hints to guide agents toward better memory hygiene.
// All state is in-memory and scoped to the lifetime of one stdio session.

export type SessionHint = {
  type: string;
  message: string;
  suggestedTool?: string;
};

const WRITE_TOOLS = new Set([
  "brain_upsert_fact",
  "brain_record_decision",
  "brain_record_task"
]);

const READ_TOOLS = new Set([
  "brain_context_packet",
  "brain_search",
  "brain_get_timeline",
  "brain_resume_state",
  "brain_handoff_state",
  "brain_profile",
  "brain_fact_history",
  "brain_decision_history"
]);

export class SessionTracker {
  private calledResumeState = false;
  private calledHandoffState = false;
  private writeCount = 0;
  private contextPacketCount = 0;

  onToolSuccess(tool: string): SessionHint[] {
    const hints: SessionHint[] = [];

    if (tool === "brain_resume_state") {
      this.calledResumeState = true;
    }

    if (tool === "brain_handoff_state") {
      this.calledHandoffState = true;
    }

    if (WRITE_TOOLS.has(tool)) {
      this.writeCount++;
    }

    if (tool === "brain_context_packet") {
      this.contextPacketCount++;

      // Nudge to call resume_state for continuity on first context_packet
      // if they haven't already — resume_state provides open commitments and
      // conventions that context_packet alone doesn't surface.
      if (!this.calledResumeState && this.contextPacketCount === 1) {
        hints.push({
          type: "resume_state_nudge",
          message:
            "Consider calling brain.resume_state to load open commitments and continuity context for your scope. It provides richer session state than context_packet alone.",
          suggestedTool: "brain_resume_state"
        });
      }
    }

    if (READ_TOOLS.has(tool) && this.writeCount === 0 && this.contextPacketCount >= 3) {
      hints.push({
        type: "write_nudge",
        message:
          "You have retrieved context several times but haven't stored any outcomes. Use brain.upsert_fact or brain.record_decision to persist findings for future agents.",
        suggestedTool: "brain_upsert_fact"
      });
    }

    return hints;
  }

  // Returns hints that should accompany a handoff_state or session close.
  getHandoffHints(): SessionHint[] {
    const hints: SessionHint[] = [];
    if (this.writeCount > 0 && !this.calledHandoffState) {
      hints.push({
        type: "handoff_reminder",
        message: `Session had ${this.writeCount} write(s) but brain.handoff_state was never called. Call it to generate a structured briefing for the next agent.`,
        suggestedTool: "brain_handoff_state"
      });
    }
    return hints;
  }
}
