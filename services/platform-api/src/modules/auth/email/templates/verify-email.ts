import { baseLayout } from "./base.layout.js";

export function verifyEmailTemplate(name: string, verifyUrl: string): { subject: string; html: string; text: string } {
  const subject = "Verify your OneBrain email";

  const html = baseLayout(`
    <h2 style="margin:0 0 16px">Confirm your email address</h2>
    <p style="margin:0 0 24px">Hi ${name},</p>
    <p style="margin:0 0 24px">
      Thanks for signing up. Click the button below to verify your email address
      and activate your account.
    </p>
    <a href="${verifyUrl}" style="display:inline-block;padding:12px 28px;background:#6366f1;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">
      Verify email
    </a>
    <p style="margin:24px 0 0;font-size:13px;color:#6b7280;">
      This link expires in 24 hours. If you didn't create an account, you can safely ignore this email.
    </p>
    <p style="margin:12px 0 0;font-size:12px;color:#9ca3af;word-break:break-all;">
      Or copy this link: ${verifyUrl}
    </p>
  `);

  const text = `Hi ${name},\n\nVerify your OneBrain email:\n${verifyUrl}\n\nThis link expires in 24 hours.`;

  return { subject, html, text };
}
