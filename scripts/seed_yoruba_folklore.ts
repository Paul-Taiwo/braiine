import { dispatchToolCall } from "../services/mcp-server/src/index.js";

async function main() {
  const claims = {
    sub: "paul",
    tenant_id: "t1",
    roles: ["owner"],
    scopes: ["brain.read", "brain.write"],
    exp: Math.floor(Date.now() / 1000) + 3600,
    iat: Math.floor(Date.now() / 1000),
    jti: `yoruba-seed-${Date.now()}`
  };

  const scope = {
    scopeType: "org" as const,
    scopeId: "yoruba-folklore-game",
    projectId: "routined"
  };

  const events = [
    {
      eventType: "task.updated",
      payload: {
        id: "task-story-loop",
        title: "Design exploration loop: village -> forest shrine -> river spirit",
        status: "open",
        assigneeId: "paul"
      }
    },
    {
      eventType: "decision.recorded",
      payload: {
        id: "decision-tone",
        title: "Use Yoruba-inspired names and oral-story cadence",
        status: "open",
        ownerId: "paul"
      }
    },
    {
      eventType: "task.updated",
      payload: {
        id: "task-combat-lite",
        title: "Prototype light turn-based encounter with trickster spirits",
        status: "open",
        assigneeId: "paul"
      }
    }
  ];

  for (const event of events) {
    await dispatchToolCall(
      {
        tool: "brain_capture_event",
        input: {
          tenantId: "t1",
          actorId: "paul",
          scope,
          eventType: event.eventType,
          payload: event.payload,
          provenance: {
            idempotencyKey: `seed-${event.payload.id}-${Date.now()}`
          }
        }
      },
      undefined,
      { claims }
    );
  }

  const resume = await dispatchToolCall(
    {
      tool: "brain_resume_state",
      input: {
        tenantId: "t1",
        actorId: "paul",
        scope,
        profile: "deep"
      }
    },
    undefined,
    { claims }
  );

  console.log(JSON.stringify(resume.output, null, 2));
}

main();
