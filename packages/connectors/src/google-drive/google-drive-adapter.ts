import type {
  ConnectorAdapter,
  ConnectorCredentials,
  NormalizedDocument,
  RootCandidate,
  SourceChangeEvent,
  SourceUnit
} from "../types.js";
import { ConnectorAuthError, TOKEN_REQUEST_TIMEOUT_MS } from "../registry.js";
import { driveFetch, driveFetchText } from "./client.js";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
const SCOPE = "https://www.googleapis.com/auth/drive.readonly openid email";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const DOC_MIME = "application/vnd.google-apps.document";
const GOOGLE_APPS_PREFIX = "application/vnd.google-apps.";
const TEXT_MIMES = new Set(["text/markdown", "text/plain"]);
const TEXT_EXTENSION = /\.(md|txt)$/i;
const MAX_FILE_BYTES = 1024 * 1024;
const FILE_FIELDS = "nextPageToken,files(id,name,mimeType,version,size,webViewLink)";

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} env var is required`);
  return value;
}

interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
}

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  version: string;
  size?: string;
  webViewLink?: string;
}

interface DriveFileList {
  files: DriveFile[];
  nextPageToken?: string;
}

interface SharedDriveList {
  drives: { id: string; name: string }[];
  nextPageToken?: string;
}

type DriveRoot = { kind: "drive" | "folder"; id: string };

const DRIVE_ID = /^[A-Za-z0-9_-]+$/;

function parseRoot(rootExternalId: string): DriveRoot {
  const [kind, id] = rootExternalId.split(":", 2);
  if ((kind !== "drive" && kind !== "folder") || !id || !DRIVE_ID.test(id)) throw new Error(`Invalid Google Drive root: ${rootExternalId}`);
  return { kind, id };
}

function isSyncable(file: DriveFile): boolean {
  if (file.mimeType === DOC_MIME) return true;
  if (file.mimeType.startsWith(GOOGLE_APPS_PREFIX)) return false;
  if (!TEXT_MIMES.has(file.mimeType) && !TEXT_EXTENSION.test(file.name)) return false;
  return Number(file.size ?? "0") <= MAX_FILE_BYTES;
}

async function requestToken(params: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      ...params,
      client_id: env("GOOGLE_DRIVE_CLIENT_ID"),
      client_secret: env("GOOGLE_DRIVE_CLIENT_SECRET")
    })
  });
  const body = await res.text();
  if (!res.ok) {
    const message = `Google OAuth ${params.grant_type} failed (${res.status}): ${body.slice(0, 300)}`;
    if (params.grant_type === "refresh_token" && body.includes("invalid_grant")) throw new ConnectorAuthError(message);
    throw new Error(message);
  }
  return JSON.parse(body) as TokenResponse;
}

async function listAll<T, P extends { nextPageToken?: string }>(
  creds: ConnectorCredentials,
  path: string,
  params: Record<string, string>,
  items: (page: P) => T[]
): Promise<T[]> {
  const results: T[] = [];
  let pageToken: string | undefined;
  do {
    const query = new URLSearchParams({ ...params, ...(pageToken ? { pageToken } : {}) });
    const page = await driveFetch<P>(`${path}?${query}`, creds.accessToken);
    results.push(...items(page));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return results;
}

export class GoogleDriveAdapter implements ConnectorAdapter {
  readonly kind = "google-drive";
  readonly requiredEnv = ["GOOGLE_DRIVE_CLIENT_ID", "GOOGLE_DRIVE_CLIENT_SECRET", "GOOGLE_DRIVE_REDIRECT_URI"] as const;
  readonly reconcileIntervalMs = 15 * 60_000;

  buildAuthUrl(state: string): string {
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.searchParams.set("client_id", env("GOOGLE_DRIVE_CLIENT_ID"));
    url.searchParams.set("redirect_uri", env("GOOGLE_DRIVE_REDIRECT_URI"));
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", SCOPE);
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("include_granted_scopes", "true");
    url.searchParams.set("state", state);
    return url.toString();
  }

  async exchangeCode(code: string) {
    const tokens = await requestToken({
      grant_type: "authorization_code",
      code,
      redirect_uri: env("GOOGLE_DRIVE_REDIRECT_URI")
    });
    if (!tokens.refresh_token) throw new Error("Google OAuth exchange returned no refresh token");

    const res = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    if (!res.ok) {
      throw new Error(`Google userinfo failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    }
    const user = (await res.json()) as { sub: string; email: string };
    return {
      credentials: {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresAt: Date.now() + tokens.expires_in * 1000
      } as ConnectorCredentials,
      externalWorkspaceId: user.sub,
      externalWorkspaceName: user.email
    };
  }

  async refreshCredentials(creds: ConnectorCredentials): Promise<ConnectorCredentials> {
    if (!creds.refreshToken) throw new ConnectorAuthError("Google Drive connection has no refresh token");
    const tokens = await requestToken({ grant_type: "refresh_token", refresh_token: creds.refreshToken });
    return {
      ...creds,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? creds.refreshToken,
      expiresAt: Date.now() + tokens.expires_in * 1000
    };
  }

  async listRoots(creds: ConnectorCredentials): Promise<RootCandidate[]> {
    const drives = await listAll<RootCandidate, SharedDriveList>(
      creds,
      "/drives",
      { pageSize: "100" },
      (page) => page.drives.map((d) => ({ externalId: `drive:${d.id}`, title: d.name, rootType: "shared_drive" }))
    );
    const folders = await listAll<RootCandidate, DriveFileList>(
      creds,
      "/files",
      {
        q: `'root' in parents and mimeType='${FOLDER_MIME}' and trashed=false`,
        fields: "nextPageToken,files(id,name,webViewLink)",
        pageSize: "1000",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true"
      },
      (page) =>
        page.files.map((f) => ({ externalId: `folder:${f.id}`, title: f.name, rootType: "folder", url: f.webViewLink }))
    );
    return [...drives, ...folders];
  }

  async fetchTree(creds: ConnectorCredentials, rootExternalId: string): Promise<SourceUnit[]> {
    const root = parseRoot(rootExternalId);
    const scope: Record<string, string> = root.kind === "drive" ? { corpora: "drive", driveId: root.id } : {};
    const units: SourceUnit[] = [];
    const queue = [root.id];
    const visited = new Set<string>();

    while (queue.length > 0) {
      const folderId = queue.shift()!;
      if (visited.has(folderId)) continue;
      visited.add(folderId);

      const files = await listAll<DriveFile, DriveFileList>(
        creds,
        "/files",
        {
          q: `'${folderId}' in parents and trashed=false`,
          fields: FILE_FIELDS,
          pageSize: "1000",
          supportsAllDrives: "true",
          includeItemsFromAllDrives: "true",
          ...scope
        },
        (page) => page.files
      );
      for (const file of files) {
        if (file.mimeType === FOLDER_MIME) {
          queue.push(file.id);
          continue;
        }
        if (!isSyncable(file)) continue;
        units.push({
          externalId: file.id,
          title: file.name.replace(TEXT_EXTENSION, ""),
          revision: file.version,
          parentExternalId: folderId,
          url: file.webViewLink
        });
      }
    }
    return units;
  }

  async fetchContent(creds: ConnectorCredentials, unit: SourceUnit): Promise<NormalizedDocument> {
    const id = encodeURIComponent(unit.externalId);
    const file = await driveFetch<{ mimeType: string }>(
      `/files/${id}?fields=mimeType&supportsAllDrives=true`,
      creds.accessToken
    );
    const path =
      file.mimeType === DOC_MIME
        ? `/files/${id}/export?mimeType=${encodeURIComponent("text/markdown")}`
        : `/files/${id}?alt=media&supportsAllDrives=true`;
    const markdown = await driveFetchText(path, creds.accessToken);
    return { title: unit.title, markdown, url: unit.url };
  }

  verifyWebhook(): boolean {
    return false;
  }

  parseWebhookEvents(): SourceChangeEvent[] {
    return [];
  }
}
