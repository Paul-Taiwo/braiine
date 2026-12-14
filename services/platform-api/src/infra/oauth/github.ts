import type { OAuthProfile, OAuthTokens } from "./types.js";

const GITHUB_AUTH_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_USER_URL = "https://api.github.com/user";
const GITHUB_EMAILS_URL = "https://api.github.com/user/emails";

export function buildGithubAuthUrl(state: string, redirectUri: string): string {
  const params = new URLSearchParams({
    client_id: process.env.GITHUB_CLIENT_ID!,
    redirect_uri: redirectUri,
    scope: "read:user user:email",
    state,
  });
  return `${GITHUB_AUTH_URL}?${params}`;
}

export async function exchangeGithubCode(code: string, redirectUri: string): Promise<OAuthTokens> {
  const res = await fetch(GITHUB_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      code,
      client_id: process.env.GITHUB_CLIENT_ID!,
      client_secret: process.env.GITHUB_CLIENT_SECRET!,
      redirect_uri: redirectUri,
    }),
  });
  if (!res.ok) throw new Error(`GitHub token exchange failed: ${res.status}`);
  const data = (await res.json()) as { access_token: string; refresh_token?: string };
  if (!data.access_token) throw new Error("GitHub token exchange returned no access_token");
  return { accessToken: data.access_token, refreshToken: data.refresh_token ?? null };
}

export async function fetchGithubProfile(accessToken: string): Promise<OAuthProfile> {
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };

  const [userRes, emailsRes] = await Promise.all([
    fetch(GITHUB_USER_URL, { headers }),
    fetch(GITHUB_EMAILS_URL, { headers }),
  ]);
  if (!userRes.ok) throw new Error(`GitHub user fetch failed: ${userRes.status}`);

  const user = (await userRes.json()) as { id: number; name?: string; avatar_url?: string; email?: string };

  // Only ever trust an email GitHub has verified. The public-profile `user.email`
  // is unverified and must not be used for account linking (account-takeover vector).
  if (!emailsRes.ok) throw new Error(`GitHub email fetch failed: ${emailsRes.status}`);
  const emails = (await emailsRes.json()) as Array<{ email: string; primary: boolean; verified: boolean }>;
  const email = emails.find((e) => e.primary && e.verified)?.email ?? emails.find((e) => e.verified)?.email ?? null;

  if (!email) throw new Error("GitHub account has no verified email");

  return {
    provider: "github",
    providerAccountId: String(user.id),
    email,
    emailVerified: true,
    name: user.name ?? null,
    avatarUrl: user.avatar_url ?? null,
  };
}
