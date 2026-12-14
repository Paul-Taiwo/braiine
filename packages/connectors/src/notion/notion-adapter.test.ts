import { afterEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { NotionAdapter } from "./notion-adapter.js";

const ENV = ["NOTION_CLIENT_ID", "NOTION_CLIENT_SECRET", "NOTION_REDIRECT_URI", "NOTION_WEBHOOK_VERIFICATION_TOKEN"] as const;

afterEach(() => {
  for (const k of ENV) delete process.env[k];
});

function setEnv() {
  process.env.NOTION_CLIENT_ID = "cid";
  process.env.NOTION_CLIENT_SECRET = "csec";
  process.env.NOTION_REDIRECT_URI = "https://api.example.com/connectors/notion/callback";
  process.env.NOTION_WEBHOOK_VERIFICATION_TOKEN = "vtok";
}

describe("NotionAdapter", () => {
  it("buildAuthUrl embeds client id, redirect and state", () => {
    setEnv();
    const url = new URL(new NotionAdapter().buildAuthUrl("st4te"));
    expect(url.origin + url.pathname).toBe("https://api.notion.com/v1/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("cid");
    expect(url.searchParams.get("redirect_uri")).toBe("https://api.example.com/connectors/notion/callback");
    expect(url.searchParams.get("state")).toBe("st4te");
    expect(url.searchParams.get("response_type")).toBe("code");
  });

  it("verifyWebhook accepts a valid X-Notion-Signature and rejects bad ones", () => {
    setEnv();
    const adapter = new NotionAdapter();
    const body = JSON.stringify({ type: "page.content_updated", entity: { id: "p1" }, workspace_id: "w1" });
    const sig = "sha256=" + createHmac("sha256", "vtok").update(body).digest("hex");
    expect(adapter.verifyWebhook({ "x-notion-signature": sig }, body)).toBe(true);
    expect(adapter.verifyWebhook({ "x-notion-signature": "sha256=deadbeef" }, body)).toBe(false);
    expect(adapter.verifyWebhook({}, body)).toBe(false);
  });

  it("parseWebhookEvents maps entity + workspace ids and drops malformed payloads", () => {
    setEnv();
    const adapter = new NotionAdapter();
    expect(
      adapter.parseWebhookEvents({ type: "page.content_updated", workspace_id: "w1", entity: { id: "page-9", type: "page" } })
    ).toEqual([{ externalWorkspaceId: "w1", entityExternalId: "page-9" }]);
    expect(adapter.parseWebhookEvents({ nothing: true })).toEqual([]);
  });
});
