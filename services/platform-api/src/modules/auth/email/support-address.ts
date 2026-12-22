import { settingOrLocalDefault } from '../../../infra/environment.js';

const LOCAL_SUPPORT_ADDRESS = 'support@example.com';
const PLAIN_EMAIL_ADDRESS = /^[^\s<>"'&@]+@[^\s<>"'&@]+$/;
const NOT_A_PLAIN_ADDRESS = 'EMAIL_SUPPORT_ADDRESS must be a plain email address';

export function supportAddress(): string {
  const address = settingOrLocalDefault('EMAIL_SUPPORT_ADDRESS', LOCAL_SUPPORT_ADDRESS);
  if (!PLAIN_EMAIL_ADDRESS.test(address)) throw new Error(NOT_A_PLAIN_ADDRESS);
  return address;
}
