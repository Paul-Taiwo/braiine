import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectorAuthError } from "./registry.js";
import { notionFetch } from "./notion/client.js";
import { githubFetch } from "./github/client.js";
import { linearQuery } from "./linear/client.js";
import { confluenceFetch } from "./confluence/client.js";
import { driveFetch } from "./google-drive/client.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function respondWith(status: number): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    new Response(JSON.stringify({ message: "nope" }), { status, headers: { "content-type": "application/json" } }));
}

const clients: Array<[string, () => Promise<unknown>]> = [
  ["Notion", () => notionFetch("/users/me", "t")],
  ["GitHub", () => githubFetch("/installation/repositories", "t")],
  ["Linear", () => linearQuery("viewer", "{ viewer { id } }", {}, "t")],
  ["Confluence", () => confluenceFetch("cloud", "/wiki/api/v2/spaces", "t")],
  ["Google Drive", () => driveFetch("/files", "t")]
];

describe("source API clients", () => {
  it.each(clients)("%s reports a rejected token as a sign-in failure", async (_name, call) => {
    respondWith(401);
    await expect(call()).rejects.toBeInstanceOf(ConnectorAuthError);
  });

  it.each(clients)("%s keeps a plain 403 as an ordinary error", async (_name, call) => {
    respondWith(403);
    const error = await call().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ConnectorAuthError);
  });
});
