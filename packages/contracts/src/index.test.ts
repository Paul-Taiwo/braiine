import { describe, expect, it } from "vitest";
import {
  ArtifactTypeSchema,
  KnowledgeItemDtoSchema,
  McpToolNameSchema,
  McpToolRequestSchema,
  McpToolResponseSchema,
  MemoryEventQuerySchema,
  ResumeStateInputSchema,
  SessionDtoSchema
} from "./index.js";

describe("MCP contract schemas", () => {
  it("validates tool request", () => {
    const req = McpToolRequestSchema.parse({
      tool: "brain_context_packet",
      input: {
        tenantId: "t1",
        actorId: "a1",
        task: "brief",
        scope: { channels: [] },
        budget: { maxTokens: 100, mode: "cheap" }
      }
    });

    expect(req.tool).toBe("brain_context_packet");
  });

  it("validates tool response", () => {
    const res = McpToolResponseSchema.parse({
      tool: "brain_context_packet",
      output: {
        packetId: "pkt_1",
        summary: "ok",
        facts: [],
        decisions: [],
        tasks: [],
        citations: [],
        truncation: {
          applied: false,
          reason: null,
          estimatedTokens: 0,
          maxTokens: 100,
          droppedItems: 0
        }
      }
    });

    expect((res.output as { packetId: string }).packetId).toBe("pkt_1");
  });

  it("coerces query limit for memory event reads", () => {
    const q = MemoryEventQuerySchema.parse({ tenantId: "t1", limit: "10" });
    expect(q.limit).toBe(10);
  });

  it("includes V2 tool names", () => {
    const values = McpToolNameSchema.options;
    expect(values).toContain("brain_resume_state");
    expect(values).toContain("brain_handoff_state");
    expect(values).toContain("brain_state_diff");
    expect(values).toContain("brain_evidence_trace");
    expect(values).toContain("brain_capture_event");
    expect(values).toContain("brain_get_conventions");
    expect(values).toContain("brain_profile");
    expect(values).toContain("brain_fact_history");
    expect(values).toContain("brain_decision_history");
    expect(values).toContain("brain_ingest_text");
  });

  it("validates shared V2 scope schema", () => {
    const parsed = ResumeStateInputSchema.parse({
      tenantId: "t1",
      actorId: "a1",
      scope: {
        scopeType: "org",
        scopeId: "org-1",
        projectId: "p1"
      }
    });

    expect(parsed.scope.scopeType).toBe("org");
    expect(parsed.scope.scopeId).toBe("org-1");
  });

  it("SessionDtoSchema accepts new shape with subscription", () => {
    const result = SessionDtoSchema.parse({
      authenticated: true,
      user: { id: "u1", email: "a@b.com", name: "A", avatarUrl: null, roles: ["owner"] },
      tenant: { id: "t1", name: "Workspace", plan: "free" },
      subscription: { status: "active", currentPeriodEnd: null },
      usage: { current: 0, limit: null },
      issuedAt: new Date().toISOString(),
      expiresAt: new Date().toISOString(),
    });
    expect(result.user?.email).toBe("a@b.com");
    expect(result.subscription?.status).toBe("active");
    expect(result.usage?.current).toBe(0);
  });

  it("ArtifactTypeSchema accepts template and persona", () => {
    expect(ArtifactTypeSchema.parse("template")).toBe("template");
    expect(ArtifactTypeSchema.parse("persona")).toBe("persona");
  });

  it("KnowledgeItemDtoSchema validates normalized item", () => {
    const result = KnowledgeItemDtoSchema.parse({
      id: "f1", type: "fact", title: "api.base_url", summary: "https://...",
      scope: { type: "individual", id: "u1" },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      metadata: {},
    });
    expect(result.type).toBe("fact");
  });

});

describe("retrieval output notices (pricing v2)", () => {
  it("SUBSCRIPTION_REQUIRED is a valid error code", async () => {
    const { ErrorCodes } = await import("./index.js");
    expect(ErrorCodes).toContain("SUBSCRIPTION_REQUIRED");
  });

  it("retrieval outputs accept optional notices", async () => {
    const { SearchOutputSchema, ResumeStateOutputSchema } = await import("./index.js");
    const withNotices = SearchOutputSchema.parse({ query: "q", hits: [], notices: ["80% used"] });
    expect(withNotices.notices).toEqual(["80% used"]);
    const without = SearchOutputSchema.parse({ query: "q", hits: [] });
    expect(without.notices).toBeUndefined();
    const resume = ResumeStateOutputSchema.parse({
      tenantId: "t1",
      actorId: "a1",
      scope: { scopeType: "individual", scopeId: "a1" },
      stateVersion: "v1",
      summary: "s",
      openCommitments: [],
      recentEvents: [],
      conventions: [],
      gaps: [],
      notices: ["limit reached"]
    });
    expect(resume.notices).toEqual(["limit reached"]);
  });

  it("requires a revision on fact and decision search hits", async () => {
    const { SearchOutputSchema } = await import("./index.js");
    for (const type of ["fact", "decision"] as const) {
      const hit = { id: "record-1", type, text: "Record", score: 1, citation: `${type}://record-1` };
      expect(SearchOutputSchema.safeParse({ query: "record", hits: [hit] }).success).toBe(false);
      expect(SearchOutputSchema.parse({ query: "record", hits: [{ ...hit, revision: 2 }] }).hits[0].revision).toBe(2);
    }
    expect(SearchOutputSchema.parse({ query: "event", hits: [{ id: "event-1", type: "event",
      text: "Event", score: 1, citation: "event://event-1" }] }).hits[0].revision).toBeUndefined();
  });
});
