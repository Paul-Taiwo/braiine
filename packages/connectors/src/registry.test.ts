import { beforeEach, describe, expect, it } from "vitest";
import { registerAdapter, getAdapter, listAdapters, clearAdapters, UnknownConnectorError } from "./registry.js";
import { FakeAdapter } from "./fake/fake-adapter.js";

describe("connector registry", () => {
  beforeEach(() => clearAdapters());

  it("registers and resolves an adapter by kind", () => {
    const fake = new FakeAdapter();
    registerAdapter(fake);
    expect(getAdapter("fake")).toBe(fake);
    expect(listAdapters()).toEqual(["fake"]);
  });

  it("throws UnknownConnectorError for unregistered kinds", () => {
    expect(() => getAdapter("nope")).toThrow(UnknownConnectorError);
  });

  it("rejects duplicate registration", () => {
    registerAdapter(new FakeAdapter());
    expect(() => registerAdapter(new FakeAdapter())).toThrow(/already registered/i);
  });
});

describe("FakeAdapter contract", () => {
  it("round-trips tree and content from its fixture", async () => {
    const fake = new FakeAdapter();
    fake.setFixture("root-1", [
      { externalId: "u1", title: "Doc One", revision: "r1", parentExternalId: null, markdown: "# One" },
      { externalId: "u2", title: "Doc Two", revision: "r1", parentExternalId: "u1", markdown: "# Two" }
    ]);
    const creds = { accessToken: "t" };
    const tree = await fake.fetchTree(creds, "root-1");
    expect(tree.map((u) => u.externalId)).toEqual(["u1", "u2"]);
    const doc = await fake.fetchContent(creds, tree[0]);
    expect(doc.markdown).toBe("# One");
  });
});
