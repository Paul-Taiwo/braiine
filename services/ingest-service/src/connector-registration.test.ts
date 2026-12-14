import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearAdapters, listAdapters } from "@one-brain/connectors";
import { registerBuiltinAdapters } from "./connector-queue.js";

const NOTION_ENV = ["NOTION_CLIENT_ID", "NOTION_CLIENT_SECRET", "NOTION_REDIRECT_URI"] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(NOTION_ENV.map((name) => [name, process.env[name]]));
  for (const name of NOTION_ENV) delete process.env[name];
  clearAdapters();
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  clearAdapters();
});

describe("registerBuiltinAdapters", () => {
  it("offers no source whose sign-in keys are missing", () => {
    registerBuiltinAdapters();
    expect(listAdapters()).not.toContain("notion");
  });

  it("offers a source once its sign-in keys are set", () => {
    process.env.NOTION_CLIENT_ID = "cid";
    process.env.NOTION_CLIENT_SECRET = "secret";
    process.env.NOTION_REDIRECT_URI = "https://api.example.com/connectors/notion/callback";
    registerBuiltinAdapters();
    expect(listAdapters()).toContain("notion");
  });
});
