import { baseLayout } from "./base.layout.js";

export function inviteTemplate(inviterName: string, workspaceName: string, acceptUrl: string): { subject: string; html: string; text: string } {
  const subject = `You've been invited to join ${workspaceName} on OneBrain`;

  const html = baseLayout(`
    <h2 style="margin:0 0 16px">You're invited!</h2>
    <p style="margin:0 0 24px">
      ${inviterName} has invited you to join <strong>${workspaceName}</strong> on OneBrain.
    </p>
    <a href="${acceptUrl}" style="display:inline-block;padding:12px 28px;background:#6366f1;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">
      Accept invite
    </a>
    <p style="margin:24px 0 0;font-size:13px;color:#6b7280;">
      This invite expires in 7 days. If you weren't expecting this, you can safely ignore it.
    </p>
    <p style="margin:12px 0 0;font-size:12px;color:#9ca3af;word-break:break-all;">
      Or copy this link: ${acceptUrl}
    </p>
  `);

  const text = `${inviterName} has invited you to join ${workspaceName} on OneBrain.\n\nAccept invite:\n${acceptUrl}\n\nThis invite expires in 7 days.`;

  return { subject, html, text };
}
