import { doubleCsrf } from 'csrf-csrf';

// SameSite=None is required in prod because the SPA and API are on
// different subdomains; 'lax'/'strict' would drop the cookie on
// cross-origin POSTs and break the double-submit check.
export const csrfUtils = doubleCsrf({
  getSecret: () => process.env.CSRF_SECRET ?? 'dev-csrf-secret',
  getSessionIdentifier: (req) => {
    const r = req as unknown as { cookies?: Record<string, string> };
    return r.cookies?.session ?? '';
  },
  cookieName: 'csrf_token',
  cookieOptions: {
    sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    httpOnly: true,
  },
  size: 64,
  getCsrfTokenFromRequest: (req) => {
    const r = req as unknown as { headers: Record<string, string | string[] | undefined> };
    const header = r.headers['x-csrf-token'];
    return Array.isArray(header) ? header[0] : (header ?? '');
  },
  ignoredMethods: ['GET', 'HEAD', 'OPTIONS'],
});
