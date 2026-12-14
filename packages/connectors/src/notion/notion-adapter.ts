import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  ConnectorAdapter,
  ConnectorCredentials,
  NormalizedDocument,
  RootCandidate,
  SourceChangeEvent,
  SourceUnit
} from "../types.js";
import { notionFetch } from "./client.js";
import { blocksToMarkdown, type NotionBlock } from "./blocks-to-markdown.js";

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} env var is required`);
  return value;
}

interface NotionPage {
  id: string;
  object: string;
  last_edited_time: string;
  url?: string;
  properties?: Record<string, { type: string; title?: { plain_text: string }[] }>;
}

interface NotionPaginated<T> {
  results: T[];
  next_cursor: string | null;
  has_more: boolean;
}

function pageTitle(page: NotionPage): string {
  for (const prop of Object.values(page.properties ?? {})) {
    if (prop.type === "title") {
      return (prop.title ?? []).map((t) => t.plain_text).join("") || "Untitled";
    }
  }
  return "Untitled";
}

export class NotionAdapter implements ConnectorAdapter {
  readonly kind = "notion";
  readonly requiredEnv = ["NOTION_CLIENT_ID", "NOTION_CLIENT_SECRET", "NOTION_REDIRECT_URI"] as const;

  buildAuthUrl(state: string): string {
    const url = new URL("https://api.notion.com/v1/oauth/authorize");
    url.searchParams.set("client_id", env("NOTION_CLIENT_ID"));
    url.searchParams.set("response_type", "code");
    url.searchParams.set("owner", "user");
    url.searchParams.set("redirect_uri", env("NOTION_REDIRECT_URI"));
    url.searchParams.set("state", state);
    return url.toString();
  }

  async exchangeCode(code: string) {
    const basic = Buffer.from(`${env("NOTION_CLIENT_ID")}:${env("NOTION_CLIENT_SECRET")}`).toString("base64");
    const res = await fetch("https://api.notion.com/v1/oauth/token", {
      method: "POST",
      headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/json" },
      body: JSON.stringify({ grant_type: "authorization_code", code, redirect_uri: env("NOTION_REDIRECT_URI") })
    });
    if (!res.ok) {
      throw new Error(`Notion OAuth exchange failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    }
    const data = (await res.json()) as { access_token: string; workspace_id: string; workspace_name: string | null };
    return {
      credentials: { accessToken: data.access_token } as ConnectorCredentials,
      externalWorkspaceId: data.workspace_id,
      externalWorkspaceName: data.workspace_name ?? "Notion workspace"
    };
  }

  async listRoots(creds: ConnectorCredentials): Promise<RootCandidate[]> {
    const candidates: RootCandidate[] = [];
    let cursor: string | undefined;
    do {
      const page = await notionFetch<NotionPaginated<NotionPage>>("/search", creds.accessToken, {
        method: "POST",
        body: JSON.stringify({ page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) })
      });
      for (const item of page.results) {
        candidates.push({
          externalId: item.id,
          title:
            item.object === "page"
              ? pageTitle(item)
              : ((item as unknown as { title?: { plain_text: string }[] }).title ?? [])
                  .map((t) => t.plain_text)
                  .join("") || "Untitled",
          rootType: item.object === "page" ? "page" : "database",
          url: item.url
        });
      }
      cursor = page.has_more ? (page.next_cursor ?? undefined) : undefined;
    } while (cursor);
    return candidates;
  }

  async fetchTree(creds: ConnectorCredentials, rootExternalId: string): Promise<SourceUnit[]> {
    const units: SourceUnit[] = [];
    const queue: Array<{ id: string; parent: string | null }> = [{ id: rootExternalId, parent: null }];
    const visited = new Set<string>();

    while (queue.length > 0) {
      const { id, parent } = queue.shift()!;
      if (visited.has(id)) continue;
      visited.add(id);

      const page = await notionFetch<NotionPage>(`/pages/${id}`, creds.accessToken);
      units.push({
        externalId: page.id,
        title: pageTitle(page),
        revision: page.last_edited_time,
        parentExternalId: parent,
        url: page.url
      });

      let cursor: string | undefined;
      do {
        const children = await notionFetch<NotionPaginated<{ id: string; type: string; has_children: boolean }>>(
          `/blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`,
          creds.accessToken
        );
        for (const child of children.results) {
          if (child.type === "child_page") queue.push({ id: child.id, parent: page.id });
        }
        cursor = children.has_more ? (children.next_cursor ?? undefined) : undefined;
      } while (cursor);
    }
    return units;
  }

  async fetchContent(creds: ConnectorCredentials, unit: SourceUnit): Promise<NormalizedDocument> {
    const blocks: Array<NotionBlock & { id: string; has_children?: boolean }> = [];
    let cursor: string | undefined;
    do {
      const page = await notionFetch<NotionPaginated<NotionBlock & { id: string; has_children?: boolean }>>(
        `/blocks/${unit.externalId}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`,
        creds.accessToken
      );
      for (const block of page.results) {
        if (block.type === "child_page") continue; // separate unit in the tree
        if (block.type === "table" && block.has_children) {
          const rows = await notionFetch<NotionPaginated<NotionBlock>>(
            `/blocks/${block.id}/children?page_size=100`,
            creds.accessToken
          );
          block.__rows = rows.results;
        }
        blocks.push(block);
      }
      cursor = page.has_more ? (page.next_cursor ?? undefined) : undefined;
    } while (cursor);

    return { title: unit.title, markdown: blocksToMarkdown(blocks), url: unit.url };
  }

  verifyWebhook(headers: Record<string, string | undefined>, rawBody: string): boolean {
    const signature = headers["x-notion-signature"];
    if (!signature) return false;
    const expected =
      "sha256=" + createHmac("sha256", env("NOTION_WEBHOOK_VERIFICATION_TOKEN")).update(rawBody).digest("hex");
    if (expected.length !== signature.length) return false;
    return timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  }

  parseWebhookEvents(payload: unknown): SourceChangeEvent[] {
    const p = payload as { workspace_id?: string; entity?: { id?: string } };
    if (!p?.workspace_id || !p?.entity?.id) return [];
    return [{ externalWorkspaceId: p.workspace_id, entityExternalId: p.entity.id }];
  }
}
