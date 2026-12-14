import { baseLayout, button, h1, p } from './base.layout.js';

export function welcomeTemplate(name: string, dashboardUrl: string): { subject: string; html: string; text: string } {
  const displayName = name || 'there';

  const html = baseLayout(`
    ${h1('Welcome to OneBrain')}
    ${p(`Hi ${displayName}, your account is ready.`)}
    ${p('OneBrain is your shared context layer across AI agents. What one agent learns, the next one knows.')}
    ${button('Go to Dashboard', dashboardUrl)}
    ${p('Here\'s what you can do now:')}
    <ul style="margin:0 0 16px;padding-left:20px;color:#1a1a1a;font-size:15px;line-height:1.8;">
      <li>Connect your first AI agent</li>
      <li>Search your shared context</li>
      <li>Invite teammates to your workspace</li>
    </ul>
  `);

  const text = `Hi ${displayName}, welcome to OneBrain!

Your account is ready. Go to your dashboard: ${dashboardUrl}

What you can do now:
- Connect your first AI agent
- Search your shared context
- Invite teammates to your workspace

— The OneBrain team`;

  return { subject: 'Welcome to OneBrain', html, text };
}
