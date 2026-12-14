export type SettingsProfileDto = {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  /** All auth methods linked to this account e.g. ["google", "password"] */
  authMethods: string[];
};

export type UpdateSettingsProfileDto = {
  name?: string;
};
