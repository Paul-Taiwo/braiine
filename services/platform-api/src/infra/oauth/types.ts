export type OAuthProfile = {
  provider: "google" | "github";
  providerAccountId: string;
  email: string;
  emailVerified: boolean;
  name: string | null;
  avatarUrl: string | null;
};

export type OAuthTokens = {
  accessToken: string;
  refreshToken: string | null;
};
