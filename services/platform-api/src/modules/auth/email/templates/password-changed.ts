import { baseLayout, button, h1, p } from './base.layout.js';

export function passwordChangedTemplate(name: string, resetUrl: string, changedAt: Date): { subject: string; html: string; text: string } {
  const displayName = name || 'there';
  const formattedDate = changedAt.toUTCString();

  const html = baseLayout(`
    ${h1('Your password was changed')}
    ${p(`Hi ${displayName},`)}
    ${p(`Your OneBrain password was successfully changed on <strong>${formattedDate}</strong>.`)}
    ${p('If this was you, no action is needed.')}
    ${p('If you didn\'t make this change, reset your password immediately:')}
    ${button('Reset Password', resetUrl)}
  `);

  const text = `Hi ${displayName},

Your OneBrain password was successfully changed on ${formattedDate}.

If this was you, no action is needed.

If you didn't make this change, reset your password immediately:
${resetUrl}

— The OneBrain team`;

  return { subject: 'Your OneBrain password was changed', html, text };
}
