import { describe, expect, it } from "vitest";
import { generate } from "./generator.js";
import { ContinuityModel, writeScope, type Claims, type Op, type RecordWrite, type ScopeChoice, type Principal } from "./model.js";

const BOOTSTRAP = [{ key: "resume.call_first", value: "Call resume first" }];
const NO_CLAIMS: Claims = { facts: [], decisions: [], tasks: [], conventions: [] };
const ORG = "t1/org:t1";

function fixture() {
  let now = Date.UTC(2026, 9, 16);
  const model = new ContinuityModel(() => now, BOOTSTRAP);
  return { model, advance: (ms: number) => { now += ms; } };
}

let keyCounter = 0;
function write(principal: Principal, scope: ScopeChoice, record: RecordWrite, expectedRevision: number | null = null,
  opKey = `op-${++keyCounter}`): Extract<Op, { type: "write" }> {
  return { type: "write", entry: "mcp", principal, scope, record, expectedRevision, opKey, spoofConnector: false };
}

function fact(id: string, key: string, value: string, expiring = false): RecordWrite {
  return { type: "fact", id, key, value, expiring };
}

function sync(root: "r1" | "r2" | "r3", units: Array<{ externalId: string; revision: string; claims: Partial<Claims> }>): Op {
  return { type: "sync", root, units: units.map((unit) => ({ ...unit, claims: { ...NO_CLAIMS, ...unit.claims } })) };
}

describe("continuity reference model", () => {
  it("counts a supersede-plus-upsert as one version with an audit change per record", () => {
    const { model } = fixture();
    model.apply(write("owner", "org", fact("f1", "billing.provider", "harbor")));
    const result = model.apply(write("owner", "org", fact("f2", "billing.provider", "falcon")));
    expect(result.bumps).toEqual([{ scope: ORG, version: 2, changes: ["fact", "fact"] }]);
    expect(model.records.get("f1")?.supersededBy).toBe("f2");
    expect(model.hasVector(model.records.get("f1")!)).toBe(false);
  });

  it("lets an edited fact replace another current fact with the same key", () => {
    const { model } = fixture();
    model.apply(write("owner", "org", fact("f1", "deploy.region", "eu")));
    model.apply({ type: "duplicate", principal: "owner", target: "f1", targetType: "fact", newId: "f2", opKey: "dup" });
    model.apply({ type: "duplicate", principal: "owner", target: "f1", targetType: "fact", newId: "f3", opKey: "dup2" });
    model.apply(write("owner", "org", fact("f2", "deploy.region (copy)", "us"), 1));
    expect(model.records.get("f3")?.supersededBy).toBe("f2");
    expect(model.isAgentVisible(model.records.get("f2")!)).toBe(true);
  });

  it("does not bump for a no-op write", () => {
    const { model } = fixture();
    model.apply(write("owner", "org", fact("f1", "deploy.region", "eu")));
    expect(model.apply(write("owner", "org", fact("f1", "deploy.region", "eu"), 1)).bumps).toEqual([]);
  });

  it("rejects a stale or missing expectedRevision on update", () => {
    const { model } = fixture();
    model.apply(write("owner", "org", fact("f1", "deploy.region", "eu")));
    model.apply(write("owner", "org", fact("f1", "deploy.region", "us"), 1));
    expect(model.apply(write("owner", "org", fact("f1", "deploy.region", "apac"), 1)).outcome).toBe("conflict");
    expect(model.apply(write("owner", "org", fact("f1", "deploy.region", "apac"), null)).outcome).toBe("conflict");
    expect(model.apply(write("owner", "org", fact("f1", "deploy.region", "apac"), 2)).outcome).toBe("ok");
  });

  it("rejects a stale revision even when the value is unchanged", () => {
    const { model } = fixture();
    model.apply(write("owner", "org", fact("f1", "deploy.region", "eu")));
    expect(model.apply(write("owner", "org", fact("f1", "deploy.region", "eu"), 2)).outcome).toBe("conflict");
    expect(model.apply(write("owner", "org", fact("f1", "deploy.region", "eu"))).outcome).toBe("ok");
  });

  it("rejects a create that claims a prior revision", () => {
    const { model } = fixture();
    expect(model.apply(write("owner", "org", fact("f1", "k", "v"), 3)).outcome).toBe("conflict");
    expect(model.records.has("f1")).toBe(false);
  });

  it("authorizes writes by live membership and role", () => {
    const { model } = fixture();
    expect(model.apply(write("member", "org", fact("f1", "k", "v"))).outcome).toBe("denied");
    expect(model.apply(write("member", "self", fact("f2", "k", "v"))).outcome).toBe("ok");
    expect(model.apply(write("removedMember", "self", fact("f3", "k", "v"))).outcome).toBe("denied");
    expect(model.apply(write("otherTenant", "org", fact("f4", "k", "v"))).outcome).toBe("denied");
    expect(model.scopeView("removedMember", "org")).toBe("denied");
    expect(model.scopeView("member", "org")).not.toBe("denied");
  });

  it("answers a lifecycle change on an unreadable record the same as on a missing one", () => {
    const { model } = fixture();
    model.apply(write("member", "self", fact("f1", "private.note", "mine")));
    const archive = (target: string): Op => ({ type: "lifecycle", action: "archive", principal: "admin", target,
      targetType: "fact", opKey: `archive-${target}` });
    expect(model.apply(archive("f1"))).toMatchObject({ outcome: "denied", bumps: [] });
    expect(model.apply(archive("missing")).outcome).toBe("denied");
    expect(model.records.get("f1")?.lifecycle).toBe("live");
  });

  it("hides another member's individual records", () => {
    const { model } = fixture();
    model.apply(write("member", "self", fact("f1", "private.note", "mine")));
    expect(model.readable("admin").map((record) => record.id)).not.toContain("f1");
    expect(model.readable("member").map((record) => record.id)).toContain("f1");
  });

  it("bumps both scopes once on transfer", () => {
    const { model } = fixture();
    model.apply(write("owner", "self", fact("f1", "k", "v")));
    const result = model.apply({ type: "transfer", principal: "owner", target: "f1", targetType: "fact", to: "org", opKey: "move" });
    expect(result.bumps.map((bump) => [bump.scope, bump.changes])).toEqual([
      ["t1/individual:owner", ["fact"]], [ORG, ["fact"]]
    ]);
    expect(model.records.get("f1")?.scope).toEqual(writeScope("owner", "org"));
  });

  it("replays a repeated operation key and rejects a reused key with a new payload", () => {
    const { model } = fixture();
    const first = write("owner", "org", fact("f1", "k", "v"), null, "same");
    model.apply(first);
    expect(model.apply(first)).toMatchObject({ replayed: true, bumps: [] });
    expect(model.apply({ ...first, record: fact("f1", "k", "other") }).outcome).toBe("conflict");
  });

  it("keeps a time-expired fact's vector but hides it from agents", () => {
    const { model, advance } = fixture();
    model.apply(write("owner", "org", fact("f1", "expiring.key", "v", true)));
    const record = model.records.get("f1")!;
    advance(60_000);
    expect(model.hasVector(record)).toBe(true);
    expect(model.isAgentVisible(record)).toBe(false);
  });

  it("rejects a web task status change without a revision before checking who sent it", () => {
    const { model } = fixture();
    model.apply(write("owner", "org", { type: "task", id: "t1", title: "Draft onboarding checklist", status: "open" }));
    const result = model.apply({ ...write("member", "org", { type: "task", id: "t1", title: "Draft onboarding checklist", status: "open" }), entry: "web" });
    expect(result.outcome).toBe("conflict");
  });

  it("keeps a fact's expiry through a web edit and restates it through an agent upsert", () => {
    const { model, advance } = fixture();
    model.apply(write("owner", "self", fact("f1", "expiring.web", "v1", true)));
    model.apply(write("owner", "self", fact("f2", "expiring.mcp", "v1", true)));
    model.apply({ ...write("owner", "self", fact("f1", "expiring.web", "v2"), 1), entry: "web" });
    model.apply(write("owner", "self", fact("f2", "expiring.mcp", "v2"), 1));
    advance(60_000);
    expect(model.isAgentVisible(model.records.get("f1")!)).toBe(false);
    expect(model.isAgentVisible(model.records.get("f2")!)).toBe(true);
  });

  it("flags a near-duplicate fact under another key with its own scope version", () => {
    const { model } = fixture();
    model.apply(write("owner", "self", fact("f1", "billing.provider (copy)", "copper-86")));
    const result = model.apply(write("owner", "self", fact("f2", "billing.provider (copy) (copy)", "copper-86")));
    expect(result.bumps.map((bump) => bump.version)).toEqual([2, 3]);
    expect([...model.possibleDuplicates.keys()]).toEqual(["f1|f2"]);
    expect(model.apply(write("owner", "self", fact("f2", "billing.provider (copy) (copy)", "copper-86"))).bumps)
      .toEqual([]);
  });

  it("closes a fact's open possible duplicates in the same version when it is moved or archived", () => {
    const pair = () => {
      const { model } = fixture();
      model.apply(write("owner", "self", fact("f1", "billing.provider (copy)", "copper-86")));
      model.apply(write("owner", "self", fact("f2", "billing.provider (copy) (copy)", "copper-86")));
      return model;
    };
    const moved = pair();
    expect(moved.apply({ type: "transfer", principal: "owner", target: "f2", targetType: "fact",
      to: "org", opKey: "move" }).bumps.map((bump) => bump.changes)).toEqual([["fact", "fact"], ["fact"]]);
    const archived = pair();
    expect(archived.apply({ type: "lifecycle", action: "archive", principal: "owner", target: "f2",
      targetType: "fact", opKey: "archive" }).bumps.map((bump) => bump.changes)).toEqual([["fact", "fact"]]);
    expect(archived.apply({ type: "lifecycle", action: "archive", principal: "owner", target: "f1",
      targetType: "fact", opKey: "archive-again" }).bumps.map((bump) => bump.changes)).toEqual([["fact"]]);
  });

  it("recreates a deleted task when an agent ingests the same text again", () => {
    const { model } = fixture();
    const ingest: Op = { type: "extract", entry: "mcp", principal: "admin", scope: "self", source: "admin-self-a",
      opKey: "op-ingest", claims: { ...NO_CLAIMS, tasks: [{ title: "Rotate signing keys" }] } };
    model.apply(ingest);
    const id = "ing:t1/individual:admin:task:Rotate signing keys";
    model.apply({ type: "lifecycle", action: "delete", principal: "admin", target: id, targetType: "task",
      opKey: "op-delete" });
    expect(model.apply(ingest).replayed).toBe(false);
    expect(model.records.get(id)).toMatchObject({ lifecycle: "live", revision: 3 });
  });

  it("attaches an extracted decision to a matching decision in the scope instead of creating another", () => {
    const { model } = fixture();
    model.apply(write("owner", "org", { type: "decision", id: "d1", title: "Ship weekly digest",
      rationale: "meadow-68", status: "accepted" }));
    const result = model.apply({ type: "extract", entry: "upload", principal: "owner", scope: "org",
      source: "owner-org-a", opKey: "op-extract", claims: { ...NO_CLAIMS,
        decisions: [{ title: "Ship weekly digest", rationale: "meadow-68" }] } });
    expect(model.records.has("doc:owner-org-a:decision:Ship weekly digest")).toBe(false);
    expect(model.records.get("d1")).toMatchObject({ status: "accepted", revision: 1 });
    expect(result.bumps).toEqual([{ scope: ORG, version: 2, changes: ["artifact", "decision"] }]);
  });

  it("does not flag facts below the similarity threshold", () => {
    const { model } = fixture();
    model.apply(write("owner", "self", fact("f1", "billing.provider", "copper-86")));
    model.apply(write("owner", "self", fact("f2", "billing.provider (copy)", "copper-86")));
    expect(model.possibleDuplicates.size).toBe(0);
  });

  it("removes vectors on archive and writes a tombstone on delete", () => {
    const { model } = fixture();
    model.apply(write("owner", "org", { type: "decision", id: "d1", title: "Adopt queue", rationale: "r", status: "open" }));
    model.apply({ type: "lifecycle", action: "archive", principal: "owner", target: "d1", targetType: "decision", opKey: "a" });
    expect(model.hasVector(model.records.get("d1")!)).toBe(false);
    model.apply({ type: "lifecycle", action: "delete", principal: "owner", target: "d1", targetType: "decision", opKey: "d" });
    expect(model.records.get("d1")?.history.at(-1)).toBe(`${ORG}|tombstone`);
  });

  it("continues history and revision when a deleted id is recreated", () => {
    const { model } = fixture();
    model.apply(write("owner", "org", fact("f1", "deploy.region", "eu")));
    model.apply({ type: "lifecycle", action: "delete", principal: "owner", target: "f1", targetType: "fact", opKey: "d" });
    model.apply(write("owner", "org", fact("f1", "deploy.region", "us")));
    expect(model.records.get("f1")).toMatchObject({ revision: 3, lifecycle: "live" });
    expect(model.records.get("f1")?.history).toEqual([`${ORG}|deploy.region|eu`, `${ORG}|tombstone`, `${ORG}|deploy.region|us`]);
  });

  it("never reopens a completed task through extraction", () => {
    const { model } = fixture();
    model.apply(sync("r1", [{ externalId: "doc-1", revision: "1", claims: { tasks: [{ title: "Rotate keys" }] } }]));
    const task = [...model.records.values()].find((record) => record.key === "Rotate keys")!;
    model.apply(write("owner", "org", { type: "task", id: task.id, title: "Rotate keys", status: "done" }, task.revision));
    model.apply(sync("r1", [{ externalId: "doc-1", revision: "2", claims: { tasks: [{ title: "Rotate keys" }] } }]));
    expect(model.records.get(task.id)?.status).toBe("done");
    expect([...model.records.values()].filter((record) => record.key === "Rotate keys")).toHaveLength(1);
  });

  it("detaches a human-edited claim from connector retirement", () => {
    const { model } = fixture();
    model.apply(sync("r1", [{ externalId: "doc-1", revision: "1", claims: { facts: [{ key: "pricing.tier", value: "a" }] } }]));
    const claim = [...model.records.values()].find((record) => record.key === "pricing.tier")!;
    model.apply({ ...write("owner", "org", fact(claim.id, "pricing.tier", "edited"), claim.revision), entry: "web" });
    model.apply(sync("r1", []));
    expect(model.records.get(claim.id)).toMatchObject({ lifecycle: "live", value: "edited" });
  });

  it("does not recreate a claim a person moved out of the org", () => {
    const { model } = fixture();
    model.apply(sync("r1", [{ externalId: "doc-1", revision: "1", claims: { facts: [{ key: "release.owner", value: "a" }] } }]));
    const claim = [...model.records.values()].find((record) => record.key === "release.owner")!;
    model.apply({ type: "transfer", principal: "owner", target: claim.id, targetType: "fact", to: "self", opKey: "move" });
    model.apply(sync("r1", [{ externalId: "doc-1", revision: "2", claims: { facts: [{ key: "release.owner", value: "b" }] } }]));
    expect([...model.records.values()].filter((record) => record.key === "release.owner")
      .map((record) => [record.id, record.value])).toEqual([[claim.id, "a"]]);
  });

  it("recreates a moved claim in the org once its document leaves and returns", () => {
    const { model } = fixture();
    const unit = (revision: string, value: string) => ({ externalId: "doc-1", revision,
      claims: { facts: [{ key: "release.owner", value }] } });
    model.apply(sync("r1", [unit("1", "a")]));
    const claim = [...model.records.values()].find((record) => record.key === "release.owner")!;
    model.apply({ type: "transfer", principal: "owner", target: claim.id, targetType: "fact", to: "self", opKey: "move" });
    model.apply(sync("r1", []));
    model.apply(sync("r1", [unit("2", "b")]));
    expect([...model.records.values()].filter((record) => record.key === "release.owner")
      .map((record) => [record.scope.scopeType, record.value])).toEqual([["individual", "a"], ["org", "b"]]);
  });

  it("does not recreate a claim a person deleted", () => {
    const { model } = fixture();
    const unit = { externalId: "doc-1", revision: "1", claims: { decisions: [{ title: "Ship digest", rationale: "r" }] } };
    model.apply(sync("r1", [unit]));
    const claim = [...model.records.values()].find((record) => record.key === "Ship digest")!;
    model.apply({ type: "lifecycle", action: "delete", principal: "owner", target: claim.id, targetType: "decision", opKey: "del" });
    model.apply(sync("r1", [{ ...unit, revision: "2" }]));
    expect([...model.records.values()].filter((record) => record.key === "Ship digest" && record.lifecycle === "live")).toHaveLength(0);
  });

  it("keeps a claim a sibling root still holds and retires it when the last root drops it", () => {
    const { model } = fixture();
    const claims = { facts: [{ key: "support.channel", value: "slack" }] };
    model.apply(sync("r1", [{ externalId: "doc-1", revision: "1", claims }]));
    model.apply(sync("r2", [{ externalId: "doc-1", revision: "1", claims }]));
    model.apply(sync("r1", [{ externalId: "doc-1", revision: "2", claims: {} }]));
    expect(model.scopeView("owner", "org")).toMatchObject({ facts: ["support.channel|slack"] });
    model.apply(sync("r2", []));
    expect(model.scopeView("owner", "org")).toMatchObject({ facts: [] });
  });

  it("bumps once for a root's folder, then once per synced document with its artifact", () => {
    const { model } = fixture();
    const first = model.apply(sync("r1", [
      { externalId: "doc-1", revision: "1", claims: { facts: [{ key: "a.b", value: "1" }], tasks: [{ title: "T" }] } },
      { externalId: "doc-2", revision: "1", claims: { decisions: [{ title: "D", rationale: "r" }] } }
    ]));
    expect(first.bumps.map((bump) => bump.changes)).toEqual([
      ["folder"], ["artifact", "fact", "task"], ["artifact", "decision"]
    ]);
    const unchanged = model.apply(sync("r1", [
      { externalId: "doc-1", revision: "1", claims: { facts: [{ key: "a.b", value: "1" }], tasks: [{ title: "T" }] } }
    ]));
    expect(unchanged.bumps.map((bump) => bump.changes)).toEqual([["artifact", "decision"]]);
  });

  it("ranks a human convention above a newer connector convention in the same scope", () => {
    const { model } = fixture();
    model.apply({ ...write("owner", "org", { type: "convention", id: "c1", key: "review.required", value: "human" }), entry: "web" });
    model.apply(sync("r1", [{ externalId: "doc-1", revision: "1", claims: { conventions: [{ key: "review.required", value: "connector" }] } }]));
    expect(model.conventions(writeScope("owner", "org"))).toContain("review.required|human");
  });

  it("ranks the narrowest scope first", () => {
    const { model } = fixture();
    model.apply({ ...write("member", "self", { type: "convention", id: "c1", key: "resume.call_first", value: "mine" }), entry: "web" });
    expect(model.scopeView("member", "self")).toMatchObject({ conventions: ["resume.call_first|mine"] });
    expect(model.scopeView("member", "org")).toMatchObject({ conventions: ["resume.call_first|Call resume first"] });
  });

  it("generates the same sequence for the same seed", () => {
    expect(generate(7, 40, BOOTSTRAP)).toEqual(generate(7, 40, BOOTSTRAP));
    expect(generate(7, 40, BOOTSTRAP)).not.toEqual(generate(8, 40, BOOTSTRAP));
  });
});
