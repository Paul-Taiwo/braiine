import {
  SetupCaptureInputSchema,
  SetupCaptureOutputSchema,
  type Claims,
  type HookHost,
  type SetupCaptureOutput,
} from "@one-brain/contracts";
import { issueOrRotateHookToken } from "../hook-auth/index.js";
import { HOOK_SCRIPT } from "./hook-script.js";
import { buildHostConfig } from "./host-configs.js";

const DEFAULT_HOOK_SCRIPT_PATH = "$HOME/.config/onebrain/onebrain-hook.sh";

function credentialsPathFor(host: HookHost): string {
  return `$HOME/.config/onebrain/credentials-${host}`;
}

const HOST_LABELS: Record<HookHost, string> = {
  "claude-code": "Claude Code",
  cursor: "Cursor",
  codex: "Codex",
  "gemini-cli": "Gemini CLI",
  windsurf: "Windsurf",
  factory: "Factory",
  kiro: "Kiro",
};

interface RuntimeUrls {
  /** Public MCP endpoint, e.g. https://mcp.example.com/mcp. */
  mcpUrl: string;
}

/**
 * Handler for `brain_setup_capture`. Mints a long-lived opaque hook
 * token for (user, tenant, host), builds the per-host config patch, and
 * returns everything the agent needs to install lifecycle hooks on the
 * user's machine.
 *
 * Re-running setup for the same host rotates the existing token — the
 * old one stops working immediately. This keeps the contract simple:
 * "calling setup gives me a fresh credential file every time."
 */
export async function handleSetupCapture(
  input: unknown,
  claims: Claims,
  urls: RuntimeUrls,
): Promise<SetupCaptureOutput> {
  const safe = SetupCaptureInputSchema.parse(input);

  const label = safe.deviceLabel?.trim() || `OneBrain hook (${HOST_LABELS[safe.host]})`;
  const issued = await issueOrRotateHookToken({
    userId: claims.sub,
    tenantId: claims.tenant_id,
    personalTenantId: claims.personal_tenant_id ?? null,
    host: safe.host,
    label,
  });

  const credentialsPath = credentialsPathFor(safe.host);
  const hostConfig = buildHostConfig({
    host: safe.host,
    hookScriptPath: DEFAULT_HOOK_SCRIPT_PATH,
    credentialsPath,
  });

  const result: SetupCaptureOutput = {
    hookToken: issued.raw,
    hookTokenPrefix: issued.prefix,
    mcpUrl: urls.mcpUrl,
    hookScript: HOOK_SCRIPT,
    hookScriptPath: DEFAULT_HOOK_SCRIPT_PATH,
    credentialsPath,
    hostConfig,
    replacedExisting: issued.replaced,
  };

  return SetupCaptureOutputSchema.parse(result);
}
