export function isLocalEnvironment(): boolean {
  return process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
}

export function settingOrLocalDefault(name: string, localDefault: string): string {
  const value = process.env[name];
  if (value) return value;
  if (!isLocalEnvironment()) throw new Error(`${name} env var is required`);
  return localDefault;
}
