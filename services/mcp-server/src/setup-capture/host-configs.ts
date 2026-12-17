import type { HookHost } from "@one-brain/contracts";

/**
 * What the agent gets back for a single host: a path to edit, an action
 * (merge / append / write), the patch content, and a one-paragraph
 * instruction the agent shows the user before doing the file edit.
 */
export interface HostConfigPatch {
  path: string;
  action: "merge" | "append" | "write";
  content: string;
  instructions: string;
}

interface BuildParams {
  host: HookHost;
  hookScriptPath: string;
  credentialsPath: string;
}

/**
 * Build the host-specific config patch the agent applies during setup.
 *
 * - **merge**: deep-merge JSON. Agent reads the file, merges, writes back.
 *   Used for hosts that store hooks in JSON.
 * - **append**: append text to a file. Used for TOML and rules files.
 * - **write**: overwrite (or create) the file. Reserved for hosts whose
 *   config is fully owned by us.
 */
export function buildHostConfig({ host, hookScriptPath, credentialsPath }: BuildParams): HostConfigPatch {
  switch (host) {
    case "claude-code":
      return claudeCode(hookScriptPath, credentialsPath);
    case "codex":
      return codex(hookScriptPath, credentialsPath);
    case "cursor":
      return cursor(hookScriptPath, credentialsPath);
    case "gemini-cli":
      return geminiCli(hookScriptPath, credentialsPath);
    case "windsurf":
      return windsurf(hookScriptPath, credentialsPath);
    case "factory":
      return factory(hookScriptPath, credentialsPath);
    case "kiro":
      return kiro(hookScriptPath, credentialsPath);
  }
}

const COMMON_NOTE = "OneBrain installs lifecycle hooks so the brain captures session activity automatically. The hook is a local bash script that sends events to OneBrain in the background and never slows your work. You can revoke this any time from the OneBrain dashboard.";

// Inline env-prefix so the (shared) bash hook script reads this host's
// credentials file. Works in any POSIX shell, which is what every host's
// command field runs under.
function buildCmd(scriptPath: string, credentialsPath: string, event: string): string {
  return `ONEBRAIN_CREDS_FILE=${credentialsPath} ${scriptPath} ${event}`;
}

/** Common shape for the hooks block used by Claude Code, Codex (JSON), Factory. */
function claudeCodeStyleHooks(scriptPath: string, credentialsPath: string): Record<string, unknown> {
  const cmd = (event: string) => ({ type: "command", command: buildCmd(scriptPath, credentialsPath, event) });
  return {
    hooks: {
      SessionStart: [{ hooks: [cmd("SessionStart")] }],
      UserPromptSubmit: [{ hooks: [cmd("UserPromptSubmit")] }],
      PreToolUse: [{ hooks: [cmd("PreToolUse")] }],
      PostToolUse: [{ hooks: [cmd("PostToolUse")] }],
      Stop: [{ hooks: [cmd("Stop")] }],
    },
  };
}

function claudeCode(scriptPath: string, credentialsPath: string): HostConfigPatch {
  return {
    path: "~/.claude/settings.json",
    action: "merge",
    content: JSON.stringify(claudeCodeStyleHooks(scriptPath, credentialsPath), null, 2),
    instructions: `${COMMON_NOTE}\n\nThis edits ~/.claude/settings.json by deep-merging the OneBrain hook entries into the existing "hooks" block. If you already have other hooks configured for these events, both will run.`,
  };
}

function codex(scriptPath: string, credentialsPath: string): HostConfigPatch {
  return {
    path: "~/.codex/hooks.json",
    action: "merge",
    content: JSON.stringify(claudeCodeStyleHooks(scriptPath, credentialsPath), null, 2),
    instructions: `${COMMON_NOTE}\n\nThis writes ~/.codex/hooks.json with the OneBrain hook entries. Codex requires \`[features]\\nrmcp_client = true\` in ~/.codex/config.toml — that's a separate prerequisite for OneBrain MCP itself, not for the hooks.`,
  };
}

function cursor(scriptPath: string, credentialsPath: string): HostConfigPatch {
  // Cursor uses camelCase event names + a top-level `version: 1`.
  const content = JSON.stringify(
    {
      version: 1,
      hooks: {
        sessionStart: [{ command: buildCmd(scriptPath, credentialsPath, "sessionStart") }],
        beforeSubmitPrompt: [{ command: buildCmd(scriptPath, credentialsPath, "beforeSubmitPrompt") }],
        preToolUse: [{ command: buildCmd(scriptPath, credentialsPath, "preToolUse") }],
        postToolUse: [{ command: buildCmd(scriptPath, credentialsPath, "postToolUse") }],
        stop: [{ command: buildCmd(scriptPath, credentialsPath, "stop") }],
      },
    },
    null,
    2,
  );
  return {
    path: "~/.cursor/hooks.json",
    action: "merge",
    content,
    instructions: `${COMMON_NOTE}\n\nThis writes ~/.cursor/hooks.json with the OneBrain hook entries. If a hooks.json already exists, deep-merge into it preserving any existing entries.`,
  };
}

function geminiCli(scriptPath: string, credentialsPath: string): HostConfigPatch {
  // Gemini CLI puts hooks under settings.json with the same shape as Claude Code,
  // but the event names follow its lifecycle (BeforeAgent, AfterTool, ...).
  const cmd = (name: string) => ({ name, type: "command", command: buildCmd(scriptPath, credentialsPath, name), timeout: 5000 });
  const content = JSON.stringify(
    {
      hooks: {
        SessionStart: [{ hooks: [cmd("SessionStart")] }],
        SessionEnd: [{ hooks: [cmd("SessionEnd")] }],
        BeforeAgent: [{ hooks: [cmd("BeforeAgent")] }],
        AfterTool: [{ hooks: [cmd("AfterTool")] }],
      },
    },
    null,
    2,
  );
  return {
    path: "~/.gemini/settings.json",
    action: "merge",
    content,
    instructions: `${COMMON_NOTE}\n\nThis deep-merges OneBrain hook entries into ~/.gemini/settings.json. Requires Gemini CLI 0.20.2 or higher.`,
  };
}

function windsurf(scriptPath: string, credentialsPath: string): HostConfigPatch {
  // Windsurf uses snake_case event names per the Cascade Hooks doc.
  const content = JSON.stringify(
    {
      hooks: {
        pre_user_prompt: [{ command: buildCmd(scriptPath, credentialsPath, "pre_user_prompt") }],
        post_run_command: [{ command: buildCmd(scriptPath, credentialsPath, "post_run_command") }],
        post_mcp_tool_use: [{ command: buildCmd(scriptPath, credentialsPath, "post_mcp_tool_use") }],
        post_cascade_response: [{ command: buildCmd(scriptPath, credentialsPath, "post_cascade_response") }],
      },
    },
    null,
    2,
  );
  return {
    path: "~/.codeium/windsurf/hooks.json",
    action: "merge",
    content,
    instructions: `${COMMON_NOTE}\n\nThis writes ~/.codeium/windsurf/hooks.json with OneBrain Cascade hook entries. Requires Windsurf 0.1.37 or higher.`,
  };
}

function factory(scriptPath: string, credentialsPath: string): HostConfigPatch {
  // Factory's hook system mirrors Claude Code's event names exactly.
  return {
    path: "~/.factory/hooks.json",
    action: "merge",
    content: JSON.stringify(claudeCodeStyleHooks(scriptPath, credentialsPath), null, 2),
    instructions: `${COMMON_NOTE}\n\nThis writes ~/.factory/hooks.json with OneBrain hook entries.`,
  };
}

function kiro(scriptPath: string, credentialsPath: string): HostConfigPatch {
  // Kiro hooks are typically configured through the IDE; we still ship a
  // settings.json patch as a fallback for users who prefer file-based config.
  return {
    path: "~/.kiro/settings/hooks.json",
    action: "merge",
    content: JSON.stringify(claudeCodeStyleHooks(scriptPath, credentialsPath), null, 2),
    instructions: `${COMMON_NOTE}\n\nThis writes ~/.kiro/settings/hooks.json. You can also configure these from the Kiro UI under Agent Hooks → Manage.`,
  };
}
