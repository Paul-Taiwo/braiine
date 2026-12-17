export const HOOK_SCRIPT = `#!/usr/bin/env bash
set -u
umask 077
CREDS_FILE="\${ONEBRAIN_CREDS_FILE:-$HOME/.config/onebrain/credentials}"
LOG_FILE="$HOME/.config/onebrain/hook.log"
[ -f "$CREDS_FILE" ] || exit 0
. "$CREDS_FILE"
[ -n "\${HOOK_TOKEN:-}" ] && [ -n "\${MCP_URL:-}" ] || exit 0
EVENT="$(cat)"
[ -n "$EVENT" ] || exit 0
(
  CODE=$(printf '%s' "$EVENT" | curl -sS -o /dev/null -w '%{http_code}' \\
    -X POST "\${MCP_URL%/mcp}/hook" \\
    -H @<(builtin printf 'Authorization: Bearer %s' "$HOOK_TOKEN") \\
    -H "Content-Type: application/json" \\
    --data-binary @- --max-time 5 \\
    --retry 5 --retry-connrefused --retry-delay 1 --retry-max-time 8 2>/dev/null || echo "000")
  case "$CODE" in
    204) ;;
    401) mkdir -p "$(dirname "$LOG_FILE")" 2>/dev/null
       printf '[onebrain-hook %s] token rejected. Ask your agent to set up OneBrain capture again.\\n' "$(date '+%H:%M:%S')" >> "$LOG_FILE" 2>/dev/null ;;
    *) mkdir -p "$(dirname "$LOG_FILE")" 2>/dev/null
       printf '[onebrain-hook %s] post failed: code=%s\\n' "$(date '+%H:%M:%S')" "$CODE" >> "$LOG_FILE" 2>/dev/null ;;
  esac
) >/dev/null 2>&1 </dev/null &
disown 2>/dev/null || true
exit 0
`;
