#!/usr/bin/env bash
set -euo pipefail

input=$(cat)

# --- Model ---
model=$(echo "$input" | jq -r '.model.display_name // empty')
effort=$(echo "$input" | jq -r '.effort.level // empty')

# --- Context ---
used_pct=$(echo "$input" | jq -r '.context_window.used_percentage // empty')
ctx_size=$(echo "$input" | jq -r '.context_window.context_window_size // empty')

# --- Workspace ---
cwd=$(echo "$input" | jq -r '.workspace.current_dir // empty')

# --- Helper: format token count (e.g. 45200 -> "45k", 1500 -> "1.5k") ---
fmt_tokens() {
  local n=$1
  if [ "$n" -ge 1000 ]; then
    local k=$((n / 1000))
    local r=$(( (n % 1000) / 100 ))
    if [ "$r" -gt 0 ]; then
      printf '%d.%dk' "$k" "$r"
    else
      printf '%dk' "$k"
    fi
  else
    printf '%d' "$n"
  fi
}

# --- Colors (256-color) ---
BLUE='\033[38;5;68m'
GREEN='\033[38;5;107m'
YELLOW='\033[38;5;179m'
RED='\033[38;5;167m'
MAGENTA='\033[38;5;140m'
CYAN='\033[38;5;73m'
DIM='\033[38;5;243m'
RST='\033[0m'

# --- Nerd Font icons (via Unicode escape to avoid encoding loss) ---
ICON_MODEL=$(printf '\U000F06A9') # nf-md-robot
ICON_REPO=$(printf '\uEA62')      # nf-cod-repo
ICON_BRANCH=$(printf '\uE725')    # nf-dev-git_branch
ICON_DB=$(printf '\uF1C0')        # nf-fa-database

parts=()

# --- Model ---
if [ -n "$model" ]; then
  model_label="$model"
  if [ -n "$effort" ]; then
    model_label="${model} · ${effort}"
  fi
  parts+=("$(printf "${MAGENTA}${ICON_MODEL}${RST} ${DIM}${model_label}${RST}")")
fi

# --- Repo + Branch (git only) ---
if [ -n "$cwd" ]; then
  cd "$cwd" 2>/dev/null || true
  if git rev-parse --git-dir >/dev/null 2>&1; then
    git_common_dir=$(git rev-parse --git-common-dir 2>/dev/null)
    if [ -n "$git_common_dir" ]; then
      repo=$(basename "$(cd "$git_common_dir/.." && pwd)")
    else
      repo=$(basename "$cwd")
    fi
    branch=$(git branch --show-current 2>/dev/null || echo "")
    parts+=("$(printf "${BLUE}${ICON_REPO}${RST} ${DIM}${repo}${RST}")")
    if [ -n "$branch" ]; then
      parts+=("$(printf "${GREEN}${ICON_BRANCH}${RST} ${DIM}${branch}${RST}")")
    fi
  fi
fi

# --- Cross-session usage (Agentower footer) ---
# Deliberately outside the context-usage block below: rate_limits and
# context_window arrive independently, so gating one on the other would blank
# Agentower's footer for a reason nothing in the UI would explain. Absolute
# paths because the git block above has already cd'd into the workspace. Every
# step is swallowed — under `set -e` one unguarded failure would abort the
# script and leave the user with an empty statusline.
usage_json=$(printf '%s' "$input" | jq -c '
  def win($label):
    select(. != null)
    | select(.used_percentage != null and .resets_at != null)
    | { label: $label,
        usedPct: (.used_percentage | round
                  | if . < 0 then 0 elif . > 100 then 100 else . end),
        resetsAt: .resets_at };
  [ (.rate_limits.five_hour | win("5h")), (.rate_limits.seven_day | win("7d")) ]
  | select(length > 0)
  | { agent: "claude", updatedAt: (now | floor), windows: . }
' 2>/dev/null || true)
if [ -n "$usage_json" ] && [ -n "${HOME:-}" ]; then
  usage_dir="${HOME}/.local/state/agent-usage"
  # The temp file sits next to the target so rename stays atomic on one
  # filesystem, and carries $$ so concurrent statusline renders across sessions
  # cannot truncate each other's partial write before it lands.
  usage_tmp="$usage_dir/claude.json.$$.tmp"
  {
    mkdir -p "$usage_dir" &&
      printf '%s\n' "$usage_json" >"$usage_tmp" &&
      mv "$usage_tmp" "$usage_dir/claude.json"
  } 2>/dev/null || rm -f "$usage_tmp" 2>/dev/null || true
fi

# --- Rate-limit history ---
# Raw percentages, not the footer's rounded ones: the log exists to weigh how
# much each kind of token moves the limits, and rounding hides that. A line is
# appended only when a value moves so the file stays small enough to keep.
hist_json=$(printf '%s' "$input" | jq -c '
  (.rate_limits.five_hour // null) as $five
  | (.rate_limits.seven_day // null) as $seven
  | select($five != null or $seven != null)
  | { key: [ $five, $seven ],
      line: { ts: (now | floor), session: .session_id, fiveHour: $five,
              sevenDay: $seven, costUsd: .cost.total_cost_usd } }
' 2>/dev/null || true)
if [ -n "$hist_json" ] && [ -n "${HOME:-}" ]; then
  hist_dir="${HOME}/.local/state/agent-usage-history"
  hist_key=$(printf '%s' "$hist_json" | jq -c '.key' 2>/dev/null || true)
  last_key=$(cat "$hist_dir/claude.last" 2>/dev/null || true)
  if [ -n "$hist_key" ] && [ "$hist_key" != "$last_key" ]; then
    {
      mkdir -p "$hist_dir" &&
        printf '%s' "$hist_json" | jq -c '.line' >>"$hist_dir/claude.jsonl" &&
        printf '%s\n' "$hist_key" >"$hist_dir/claude.last"
    } 2>/dev/null || true
  fi
fi

# --- Context usage ---
if [ -n "$used_pct" ] && [ -n "$ctx_size" ]; then
  used_int=${used_pct%.*}
  : "${used_int:=0}"

  # Publish percentage to tmux pane option for Agentower to consume. Best-effort:
  # `|| true` swallows failures when the pane id became stale mid-flight so the
  # statusline stdout path below is unaffected.
  pane=${TMUX_PANE:-}
  # A background session has no TMUX_PANE; claude-pane-status.ts has written
  # its session id to the pane that shows it.
  if [ -z "$pane" ] && [ -n "${CLAUDE_JOB_DIR:-}" ]; then
    session_id=$(echo "$input" | jq -r '.session_id // empty | select(test("^[0-9a-f-]+$"))')
    if [ -n "$session_id" ]; then
      pane=$(tmux list-panes -a -f "#{==:#{@pane_session_id},$session_id}" -F '#{pane_id}' 2>/dev/null | head -n 1) || true
    fi
  fi
  if [ -n "$pane" ]; then
    tmux set -p -t "$pane" @pane_context_used_pct "$used_int" 2>/dev/null || true
  fi

  used_tokens=$(( ctx_size * used_int / 100 ))

  used_fmt=$(fmt_tokens "$used_tokens")
  total_fmt=$(fmt_tokens "$ctx_size")

  # Dynamic color for percentage
  if [ "$used_int" -lt 50 ]; then
    pct_color="$GREEN"
  elif [ "$used_int" -lt 75 ]; then
    pct_color="$YELLOW"
  else
    pct_color="$RED"
  fi

  parts+=("$(printf "${CYAN}${ICON_DB}${RST} ${DIM}${used_fmt}/${total_fmt} (${RST}${pct_color}${used_int}%%${RST}${DIM})${RST}")")
fi

# --- Join with dim separator ---
result=""
for i in "${!parts[@]}"; do
  if [ "$i" -gt 0 ]; then
    result="${result}  "
  fi
  result="${result}${parts[$i]}"
done

printf '%b' "$result"
