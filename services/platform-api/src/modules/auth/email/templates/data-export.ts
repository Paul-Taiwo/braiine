import { baseLayout } from './base.layout.js';

export function dataExportTemplate(name: string, downloadUrl: string, expiresIn: string): { subject: string; html: string; text: string } {
  const subject = 'Your OneBrain data export is ready';

  const html = baseLayout(`
    <h2 style="margin:0 0 16px;font-size:22px;font-weight:700;color:#111;">Your data export is ready</h2>
    <p style="margin:0 0 16px;color:#555;font-size:15px;line-height:1.6;">
      Hi ${name},
    </p>
    <p style="margin:0 0 24px;color:#555;font-size:15px;line-height:1.6;">
      Your data export has been generated. Click below to download it. This link expires in ${expiresIn}.
    </p>
    <table cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
      <tr>
        <td style="background:#0f0f0f;border-radius:6px;padding:12px 28px;">
          <a href="${downloadUrl}" style="color:#ffffff;font-size:15px;font-weight:600;text-decoration:none;">Download Export</a>
        </td>
      </tr>
    </table>
    <p style="margin:0;color:#999;font-size:13px;line-height:1.5;">
      The export contains all your facts, decisions, tasks, conventions, and artifact metadata in JSON format.
      If you didn't request this, you can safely ignore this email.
    </p>
  `);

  const text = [
    `Hi ${name},`,
    '',
    'Your OneBrain data export is ready.',
    `Download it here (expires in ${expiresIn}):`,
    downloadUrl,
    '',
    'The export contains all your facts, decisions, tasks, conventions, and artifact metadata in JSON format.',
  ].join('\n');

  return { subject, html, text };
}
