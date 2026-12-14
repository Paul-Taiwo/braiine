import { baseLayout, button, h1, p } from './base.layout.js';

export function passwordResetTemplate(name: string, resetUrl: string): { subject: string; html: string; text: string } {
  const displayName = name || 'there';

  const html = baseLayout(`
    ${h1('Reset your password')}
    ${p(`Hi ${displayName},`)}
    ${p('Someone requested a password reset for your OneBrain account. Click the button below to choose a new password.')}
    ${button('Reset Password', resetUrl)}
    ${p('This link expires in <strong>1 hour</strong>. If you didn\'t request this, you can safely ignore this email — your password won\'t change.')}
  `);

  const text = `Hi ${displayName},

Someone requested a password reset for your OneBrain account.

Reset your password here: ${resetUrl}

This link expires in 1 hour. If you didn't request this, ignore this email.

— The OneBrain team`;

  return { subject: 'Reset your OneBrain password', html, text };
}
