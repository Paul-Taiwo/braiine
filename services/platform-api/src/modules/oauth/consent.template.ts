function escape(value: string): string {
  return value.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

const SCOPE_DESCRIPTIONS: Record<string, string> = {
  'brain.read': 'Read your facts, decisions, tasks, conventions, and timeline',
  'brain.write': 'Capture new memories, decisions, tasks, and conventions on your behalf',
};

function describeScope(scope: string): string {
  return SCOPE_DESCRIPTIONS[scope] ?? scope;
}

export function renderConsentPage(input: {
  client: { id: string; name: string; logoUri: string | null; clientUri: string | null };
  scopes: string[];
  userEmail: string;
  authorizeParams: {
    client_id: string;
    redirect_uri: string;
    scope: string;
    state?: string;
    code_challenge: string;
    code_challenge_method: string;
    response_type: string;
  };
  csrfToken: string;
}): string {
  const scopeListItems = input.scopes
    .map((s) => `<li><span class="scope">${escape(s)}</span> — ${escape(describeScope(s))}</li>`)
    .join('\n          ');

  const hiddenInputs = [
    ...Object.entries(input.authorizeParams)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => `<input type="hidden" name="${escape(k)}" value="${escape(String(v))}" />`),
    `<input type="hidden" name="csrf_token" value="${escape(input.csrfToken)}" />`,
  ].join('\n        ');

  const clientLink = input.client.clientUri
    ? `<a href="${escape(input.client.clientUri)}" target="_blank" rel="noopener noreferrer">${escape(input.client.name)}</a>`
    : escape(input.client.name);

  const logoMarkup = input.client.logoUri
    ? `<img src="${escape(input.client.logoUri)}" alt="" class="logo" />`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize ${escape(input.client.name)} — OneBrain</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #0a0a0a;
      color: #e5e5e5;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .card {
      background: #131313;
      border: 1px solid #242424;
      border-radius: 12px;
      padding: 32px;
      max-width: 480px;
      width: 100%;
    }
    .header { display: flex; align-items: center; gap: 12px; margin-bottom: 24px; }
    .logo { width: 40px; height: 40px; border-radius: 8px; }
    h1 { margin: 0; font-size: 18px; font-weight: 600; }
    .subtitle { color: #a0a0a0; font-size: 13px; margin-top: 4px; }
    .section { margin: 24px 0; }
    .section-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: #707070; margin-bottom: 8px; }
    ul { margin: 0; padding-left: 18px; }
    li { margin-bottom: 6px; font-size: 14px; line-height: 1.5; }
    .scope { font-family: ui-monospace, 'SF Mono', monospace; color: #00ff94; font-size: 12px; }
    .user { background: #1a1a1a; border-radius: 8px; padding: 12px; font-size: 13px; }
    .actions { display: flex; gap: 12px; margin-top: 32px; }
    button {
      flex: 1;
      padding: 12px 16px;
      border-radius: 8px;
      border: 1px solid #242424;
      background: #1a1a1a;
      color: #e5e5e5;
      font-size: 14px;
      font-weight: 500;
      cursor: pointer;
      font-family: inherit;
    }
    button.primary { background: #00ff94; border-color: #00ff94; color: #0a0a0a; }
    button.primary:hover { background: #00e085; }
    button:hover { background: #242424; }
    .footnote { font-size: 11px; color: #707070; margin-top: 24px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      ${logoMarkup}
      <div>
        <h1>${clientLink} wants to access OneBrain</h1>
        <div class="subtitle">on your behalf</div>
      </div>
    </div>

    <div class="section">
      <div class="section-label">Signed in as</div>
      <div class="user">${escape(input.userEmail)}</div>
    </div>

    <div class="section">
      <div class="section-label">It will be able to</div>
      <ul>
          ${scopeListItems}
      </ul>
    </div>

    <form method="POST" action="/oauth/consent" class="actions">
      ${hiddenInputs}
      <button type="submit" name="decision" value="deny">Deny</button>
      <button type="submit" name="decision" value="allow" class="primary">Allow</button>
    </form>

    <div class="footnote">
      You can revoke access at any time in your OneBrain settings.
    </div>
  </div>
</body>
</html>`;
}
