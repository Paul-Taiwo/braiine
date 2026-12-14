import { describe, expect, it } from "vitest";
import { deniedResources, detectPiiFindings, redactDeep } from "./safety.js";

describe("ACL selection filters", () => {
  it("combines exact and wildcard deny rules without treating allows as denies", () => {
    const rules = [
      { resourceType: "fact", resourceId: "fact-a", subjectType: "principal", subjectId: "actor", effect: "deny" as const },
      { resourceType: "*", resourceId: "fact-b", subjectType: "principal", subjectId: "actor", effect: "deny" as const },
      { resourceType: "fact", resourceId: "fact-a", subjectType: "principal", subjectId: "actor", effect: "deny" as const },
      { resourceType: "fact", resourceId: "fact-c", subjectType: "principal", subjectId: "actor", effect: "allow" as const }
    ];
    expect(deniedResources(rules, "fact")).toEqual({ all: false, ids: ["fact-a", "fact-b"] });
    expect(deniedResources(rules, "task")).toEqual({ all: false, ids: ["fact-b"] });
    expect(deniedResources([...rules, {
      resourceType: "fact", resourceId: "*", subjectType: "principal", subjectId: "actor", effect: "deny" as const
    }], "fact")).toEqual({ all: true, ids: [] });
  });
});

describe("PII redaction in continuity output", () => {
  it.each([
    ["fresh database (2026-10-22)", "fresh database (2026-10-22)", []],
    ["2026-10-22T12:34:56Z", "2026-10-22T12:34:56Z", []],
    ["2026-10-22 12:34:56", "2026-10-22 12:34:56", []],
    ["release v1.2.3, revision 793", "release v1.2.3, revision 793", []],
    ["revision 123456789012", "revision 123456789012", []],
    ["build v2026.10.22.1234", "build v2026.10.22.1234", []],
    ["2026-10-22T12:34:56.123Z", "2026-10-22T12:34:56.123Z", []],
    ["793 passed, 0 failed on a fresh DB (2026-10-22)",
      "793 passed, 0 failed on a fresh DB (2026-10-22)", []],
    ["Call +234 803 123 4567", "Call [REDACTED_PHONE]", ["phone"]],
    ["Call (415) 555-0132", "Call [REDACTED_PHONE]", ["phone"]],
    ["Call 415-555-0132", "Call [REDACTED_PHONE]", ["phone"]],
    ["Email alice@example.com", "Email [REDACTED_EMAIL]", ["email"]],
    ["Package @one-brain/continuity-writes", "Package @one-brain/continuity-writes", []],
    ["Dependency typescript@5.8.2", "Dependency typescript@5.8.2", []],
  ] as const)("redacts only contact details in %s", (input, output, kinds) => {
    expect(redactDeep(input)).toBe(output);
    expect(detectPiiFindings(input).map((finding) => finding.kind)).toEqual(kinds);
  });
  it("preserves UUID-backed record references while redacting an actual phone number", () => {
    const id = "task-a-b969d66d-4350-4517-8329-469ecdd2a845";
    const output = redactDeep({
      id,
      citation: `task://${id}`,
      note: "Call +1 415-555-0100 to confirm."
    });
    expect(output.id).toBe(id);
    expect(output.citation).toBe(`task://${id}`);
    expect(output.note).toContain("[REDACTED_PHONE]");
    expect(detectPiiFindings(id)).toEqual([]);
    expect(detectPiiFindings("Call +1 415-555-0100")).toContainEqual(
      expect.objectContaining({ kind: "phone" })
    );
  });

  it("preserves underscore-prefixed event IDs with numeric UUID groups", () => {
    const eventId = "evt_12345678-1234-1234-1234-123456789012";
    expect(redactDeep({ eventId }).eventId).toBe(eventId);
    expect(detectPiiFindings(eventId)).toEqual([]);
  });
});
