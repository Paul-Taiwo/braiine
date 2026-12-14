/**
 * Bash script run by the host's lifecycle hooks. Reads the host's JSON event
 * envelope from stdin, derives a one-line summary, and POSTs it to OneBrain
 * MCP as a `brain_capture_event` tool call.
 *
 * Auth: one long-lived opaque token (`obh_*`) in the Bearer header. No refresh,
 * no rotation, no retry-on-401 logic. If the token is revoked from the
 * dashboard, the script logs once and exits 0 — capture is a side effect; we
 * never block the host. The user re-runs `brain_setup_capture` to re-enable.
 *
 * Dependencies on the host machine: bash, curl, jq.
 */
export const HOOK_SCRIPT = `#!/usr/bin/env bash
# OneBrain capture hook — auto-installed by brain_setup_capture.
# Posts host lifecycle events to OneBrain MCP.

set -u
umask 077

CREDS_FILE="\${ONEBRAIN_CREDS_FILE:-$HOME/.config/onebrain/credentials}"
LOG_FILE="$HOME/.config/onebrain/hook.log"
mkdir -p "$(dirname "$LOG_FILE")" 2>/dev/null || true

log() { printf '[onebrain-hook %s] %s\\n' "$(date '+%H:%M:%S')" "$*" >> "$LOG_FILE" 2>/dev/null || true; }

if [ ! -f "$CREDS_FILE" ]; then
  log "credentials file missing: $CREDS_FILE"
  exit 0
fi
. "$CREDS_FILE"

if [ -z "\${HOOK_TOKEN:-}" ] || [ -z "\${MCP_URL:-}" ]; then
  log "credentials malformed; skipping"
  exit 0
fi

EVENT="$(cat)"
if [ -z "$EVENT" ]; then
  exit 0
fi

HOOK_EVENT="$(printf '%s' "$EVENT" | jq -r '.hook_event_name // .event_name // .event // empty')"
SESSION_ID="$(printf '%s' "$EVENT" | jq -r '.session_id // .conversation_id // empty')"
TOOL_NAME="$(printf '%s' "$EVENT" | jq -r '.tool_name // empty')"
USER_PROMPT="$(printf '%s' "$EVENT" | jq -r '.prompt // empty')"

SUMMARY=""
case "$HOOK_EVENT" in
  SessionStart|sessionStart) SUMMARY="session start" ;;
  SessionEnd|sessionEnd) SUMMARY="session end" ;;
  PreToolUse|preToolUse|BeforeTool) SUMMARY="pre-tool: $TOOL_NAME" ;;
  PostToolUse|postToolUse|AfterTool) SUMMARY="post-tool: $TOOL_NAME" ;;
  UserPromptSubmit|beforeSubmitPrompt|BeforeAgent)
    if [ -n "$USER_PROMPT" ]; then
      SUMMARY="user: $(printf '%s' "$USER_PROMPT" | head -c 200)"
    else
      SUMMARY="user prompt"
    fi
    ;;
  Stop|stop) SUMMARY="turn end" ;;
  *) SUMMARY="\${HOOK_EVENT:-event}" ;;
esac

PAYLOAD=$(jq -n --arg type "$HOOK_EVENT" --arg summary "$SUMMARY" --arg session "$SESSION_ID" --argjson ev "$EVENT" '{
  jsonrpc: "2.0", id: 1, method: "tools/call",
  params: {
    name: "brain_capture_event",
    arguments: {
      eventType: ("hook." + ($type | ascii_downcase)),
      summary: $summary,
      sessionId: $session,
      payload: $ev
    }
  }
}')

CODE=$(curl -sS -o /dev/null -w '%{http_code}' \\
  -X POST "$MCP_URL" \\
  -H "Authorization: Bearer $HOOK_TOKEN" \\
  -H "Content-Type: application/json" \\
  -H "Accept: application/json, text/event-stream" \\
  --data "$PAYLOAD" \\
  --max-time 10 || echo "000")

case "$CODE" in
  200|204) ;;
  401)
    log "token rejected (revoked or invalid). Re-run brain_setup_capture to re-enable. event=$HOOK_EVENT"
    ;;
  *)
    log "post failed: code=$CODE event=$HOOK_EVENT"
    ;;
esac

# Hooks must never block the host on capture failures.
exit 0
`;
