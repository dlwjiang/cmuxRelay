#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

CONFIG_DIR="$HOME/.config/cmux-remote"
CONFIG_FILE="$CONFIG_DIR/bridge.env"
STATE_DIR="$HOME/.local/state/cmux-remote"
BRIDGE_PID_FILE="$STATE_DIR/bridge.pid"
BRIDGE_LOG_FILE="$STATE_DIR/bridge.log"
TS_STATE_DIR="$STATE_DIR/tailscaled"
TS_STATE_FILE="$STATE_DIR/tailscaled.state"
TS_SOCK_FILE="$STATE_DIR/tailscaled.sock"
TS_PID_FILE="$STATE_DIR/tailscaled.pid"
TS_LOG_FILE="$STATE_DIR/tailscaled.log"
PLIST_PATH="$HOME/Library/LaunchAgents/com.cmux.remote-bridge.plist"

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

node_version_supported() {
  local bin="$1"
  "$bin" -e '
    const [maj, min] = process.versions.node.split(".").map(Number);
    process.exit(maj > 22 || (maj === 22 && min >= 18) ? 0 : 1);
  ' >/dev/null 2>&1
}

find_node() {
  local candidate
  # Prefer nvm Node 22.18+ / 24+ if installed
  if [[ -d "$HOME/.nvm/versions/node" ]]; then
    for candidate in $(ls -1d "$HOME/.nvm/versions/node"/v*/bin/node 2>/dev/null | sort -V -r); do
      if [[ -x "$candidate" ]] && node_version_supported "$candidate"; then
        echo "$candidate"
        return 0
      fi
    done
  fi

  for candidate in "$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /usr/local/bin/node; do
    if [[ -n "$candidate" && -x "$candidate" ]] && node_version_supported "$candidate"; then
      echo "$candidate"
      return 0
    fi
  done

  return 1
}

find_tailscale() {
  local candidate
  for candidate in "$(command -v tailscale 2>/dev/null || true)" /opt/homebrew/bin/tailscale /usr/local/bin/tailscale /Applications/Tailscale.app/Contents/MacOS/Tailscale; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

find_tailscaled() {
  local candidate
  for candidate in "$(command -v tailscaled 2>/dev/null || true)" /opt/homebrew/bin/tailscaled /usr/local/bin/tailscaled; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

pid_matches_pattern() {
  local pid="$1"
  local pattern="$2"
  if [[ -z "$pattern" ]]; then
    return 0
  fi
  local cmdline
  cmdline="$(ps -o command= -p "$pid" 2>/dev/null || true)"
  [[ -n "$cmdline" && "$cmdline" == *"$pattern"* ]]
}

default_pid_pattern() {
  local pid_file="$1"
  case "$pid_file" in
    "$BRIDGE_PID_FILE") echo "src/index.ts" ;;
    "$TS_PID_FILE") echo "tailscaled" ;;
    *) echo "" ;;
  esac
}

is_pid_running() {
  local pid_file="$1"
  local pattern="${2:-$(default_pid_pattern "$pid_file")}"
  if [[ ! -f "$pid_file" ]]; then
    return 1
  fi
  local pid
  pid="$(cat "$pid_file" 2>/dev/null || true)"
  if [[ -n "$pid" && "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null && pid_matches_pattern "$pid" "$pattern"; then
    return 0
  fi
  return 1
}

ensure_config() {
  mkdir -p "$CONFIG_DIR" "$STATE_DIR"
  chmod 700 "$CONFIG_DIR" "$STATE_DIR"

  if [[ ! -f "$CONFIG_FILE" ]]; then
    local token
    token="$(openssl rand -hex 24)"
    cat > "$CONFIG_FILE" <<EOF
# Relay (cmux-remote) configuration (chmod 600)
# Edit this file anytime, then restart Relay to apply.

PORT=4380
BRIDGE_TOKEN=${token}

# Set if running outside a cmux pane (cmux -> Settings -> Automation -> password mode)
CMUX_SOCKET_PASSWORD=

# Optional: restrict to your Tailscale login email (e.g. you@example.com)
ALLOWED_TAILSCALE_USERS=

# Set to 1 if you run another TUN VPN/proxy on Mac (Clash/Surge/Mullvad)
# so Tailscale runs in zero-conflict userspace networking mode (requires: brew install tailscale)
USE_USERSPACE_TAILSCALE=0
EOF
    chmod 600 "$CONFIG_FILE"
    echo "Created config with permanent BRIDGE_TOKEN at:" >&2
    echo "  $CONFIG_FILE" >&2
  fi
}

load_config() {
  ensure_config
  # shellcheck disable=SC1090
  set -a
  source "$CONFIG_FILE"
  set +a
  PORT="${PORT:-4380}"
  USE_USERSPACE_TAILSCALE="${USE_USERSPACE_TAILSCALE:-0}"
}

set_config_value() {
  local key="$1"
  local value=""
  local has_pos_arg=0
  if [[ $# -ge 2 ]]; then
    if [[ "$2" == "--stdin" ]]; then
      IFS= read -r value || true
    else
      has_pos_arg=1
      value="$2"
    fi
  else
    value="${CMUX_CFG_VALUE:-}"
  fi
  ensure_config
  case "$key" in
    CMUX_SOCKET_PASSWORD|BRIDGE_TOKEN)
      if [[ "$has_pos_arg" == "1" ]]; then
        echo "ERROR: Refusing to accept secret key $key on command line (argv leaks via ps). Use CMUX_CFG_VALUE env var or --stdin." >&2
        exit 1
      fi
      ;;
    ALLOWED_TAILSCALE_USERS|USE_USERSPACE_TAILSCALE|PORT) ;;
    *)
      echo "Unsupported config key: $key" >&2
      exit 1
      ;;
  esac
  local node_bin
  node_bin="$(find_node)"
  CMUX_CFG_FILE="$CONFIG_FILE" CMUX_CFG_KEY="$key" CMUX_CFG_VAL="$value" "$node_bin" -e '
    const fs = require("node:fs");
    const file = process.env.CMUX_CFG_FILE;
    const key = process.env.CMUX_CFG_KEY;
    const val = process.env.CMUX_CFG_VAL ?? "";
    const raw = fs.readFileSync(file, "utf8");
    const safeVal = /^[A-Za-z0-9._:@/-]*$/.test(val)
      ? val
      : "\x27" + val.replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
    const lines = raw.split(/\r?\n/);
    let replaced = false;
    const out = lines.map((line) => {
      if (line.startsWith(key + "=")) {
        replaced = true;
        return `${key}=${safeVal}`;
      }
      return line;
    });
    if (!replaced) out.push(`${key}=${safeVal}`);
    fs.writeFileSync(file, out.join("\n").replace(/\n+$/, "") + "\n", { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  '
}

curl_with_auth() {
  local url="$1"
  shift
  printf 'header = "Authorization: Bearer %s"\n' "${BRIDGE_TOKEN:-}" | curl -fsS -K - "$@" "$url"
}

pair_url_json() {
  load_config
  if ! is_pid_running "$BRIDGE_PID_FILE"; then
    echo '{"ok":false,"error":"Bridge is not running. Start Relay first."}'
    exit 1
  fi
  local resp
  if ! resp="$(curl_with_auth "http://127.0.0.1:${PORT}/api/auth/pair/create" -X POST 2>/dev/null)"; then
    echo '{"ok":false,"error":"Failed to mint pairing code from local bridge."}'
    exit 1
  fi

  local ts_url=""
  local ts_bin
  if ts_bin="$(find_tailscale)"; then
    ts_url="$(get_tailscale_url "$ts_bin")"
  fi

  local node_bin
  node_bin="$(find_node)"
  CMUX_PAIR_RAW="$resp" CMUX_TS_URL="$ts_url" CMUX_PORT="$PORT" "$node_bin" -e '
    const data = JSON.parse(process.env.CMUX_PAIR_RAW || "{}");
    const tsUrl = process.env.CMUX_TS_URL || "";
    const port = process.env.CMUX_PORT || "4380";
    const baseUrl = tsUrl || `http://127.0.0.1:${port}`;
    const pairUrl = `${baseUrl}/?pair=${encodeURIComponent(data.code)}`;
    console.log(JSON.stringify({
      ok: true,
      pairUrl,
      baseUrl,
      isTailscale: Boolean(tsUrl),
      expiresAt: data.expiresAt,
      ttlSeconds: data.ttlSeconds
    }));
  '
}

status_json() {
  load_config
  local running=0
  local pid=""
  if is_pid_running "$BRIDGE_PID_FILE"; then
    running=1
    pid="$(cat "$BRIDGE_PID_FILE" 2>/dev/null || true)"
  fi

  local ts_json=""
  local ts_bin
  if ts_bin="$(find_tailscale)"; then
    ts_json="$(ts_cmd "$ts_bin" status --json 2>/dev/null || true)"
  fi

  local health_raw=""
  if [[ "$running" == "1" ]]; then
    health_raw="$(curl_with_auth "http://127.0.0.1:${PORT}/api/health" 2>/dev/null || true)"
  fi

  local autostart=0
  [[ -f "$PLIST_PATH" ]] && autostart=1

  local has_cmux_pw=0
  [[ -n "${CMUX_SOCKET_PASSWORD:-}" ]] && has_cmux_pw=1

  local node_bin
  node_bin="$(find_node)"
  CMUX_ST_RUNNING="$running" \
  CMUX_ST_PID="$pid" \
  CMUX_ST_PORT="$PORT" \
  CMUX_ST_TS_JSON="$ts_json" \
  CMUX_ST_USERSPACE="$USE_USERSPACE_TAILSCALE" \
  CMUX_ST_AUTOSTART="$autostart" \
  CMUX_ST_HASPW="$has_cmux_pw" \
  CMUX_ST_CFG="$CONFIG_FILE" \
  CMUX_ST_LOG="$BRIDGE_LOG_FILE" \
  CMUX_ST_HEALTH="$health_raw" \
  "$node_bin" -e '
    let tsConnected = false;
    let tsUrl = null;
    if (process.env.CMUX_ST_TS_JSON) {
      try {
        const ts = JSON.parse(process.env.CMUX_ST_TS_JSON);
        tsConnected = ts.BackendState === "Running";
        const dns = ts.Self && typeof ts.Self.DNSName === "string" ? ts.Self.DNSName.replace(/\.$/, "") : "";
        if (tsConnected && dns) tsUrl = `https://${dns}`;
      } catch {}
    }
    let cmuxReachable = false;
    let cmuxErrorCode = "";
    let cmuxHint = "";
    let caffeinateActive = false;
    if (process.env.CMUX_ST_HEALTH) {
      try {
        const parsed = JSON.parse(process.env.CMUX_ST_HEALTH);
        cmuxReachable = Boolean(parsed.health && parsed.health.cmuxReachable);
        cmuxErrorCode = (parsed.health && parsed.health.errorCode) || "";
        cmuxHint = (parsed.health && (parsed.health.hint || parsed.health.error)) || "";
        caffeinateActive = Boolean(parsed.caffeinate && parsed.caffeinate.active);
      } catch {}
    }
    console.log(JSON.stringify({
      running: process.env.CMUX_ST_RUNNING === "1",
      pid: process.env.CMUX_ST_PID ? Number(process.env.CMUX_ST_PID) : null,
      port: Number(process.env.CMUX_ST_PORT || "4380"),
      tailscaleConnected: tsConnected,
      tailscaleUrl: tsUrl,
      userspaceMode: process.env.CMUX_ST_USERSPACE === "1",
      autostart: process.env.CMUX_ST_AUTOSTART === "1",
      hasCmuxPassword: process.env.CMUX_ST_HASPW === "1",
      cmuxReachable,
      cmuxErrorCode,
      cmuxHint,
      caffeinateActive,
      configFile: process.env.CMUX_ST_CFG || "",
      logFile: process.env.CMUX_ST_LOG || ""
    }));
  '
}

ts_cmd() {
  local ts_bin="$1"
  shift
  if [[ "$USE_USERSPACE_TAILSCALE" == "1" ]]; then
    "$ts_bin" --socket="$TS_SOCK_FILE" "$@"
  else
    "$ts_bin" "$@"
  fi
}

get_tailscale_url() {
  local ts_bin="$1"
  local dns_name
  dns_name="$(ts_cmd "$ts_bin" status --json 2>/dev/null | sed -n 's/.*"DNSName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 || true)"
  dns_name="${dns_name%.}"
  if [[ -n "$dns_name" ]]; then
    echo "https://${dns_name}"
  fi
}

read_tailscale_state() {
  local ts_bin="$1"
  local ts_json
  ts_json="$(ts_cmd "$ts_bin" status --json 2>/dev/null || true)"
  if [[ -z "$ts_json" ]]; then
    printf '\n\n\n'
    return 0
  fi
  local node_bin
  node_bin="$(find_node)"
  CMUX_TS_JSON="$ts_json" "$node_bin" -e '
    try {
      const s = JSON.parse(process.env.CMUX_TS_JSON || "{}");
      const state = typeof s.BackendState === "string" ? s.BackendState : "";
      const authUrl = typeof s.AuthURL === "string" ? s.AuthURL : "";
      const health = Array.isArray(s.Health)
        ? s.Health.filter((x) => typeof x === "string" && x.trim()).join(" | ")
        : "";
      const clean = (v) => v.replace(/[\r\n]+/g, " ").trim();
      process.stdout.write(`${clean(state)}\n${clean(authUrl)}\n${clean(health)}\n`);
    } catch {
      process.stdout.write("\n\n\n");
    }
  '
}

is_tailscale_network_error() {
  local msg="$1"
  [[ "$msg" == *"fetch control key"* ]] \
    || [[ "$msg" == *"controlplane.tailscale.com"* ]] \
    || [[ "$msg" == *"EOF"* ]] \
    || [[ "$msg" == *"i/o timeout"* ]] \
    || [[ "$msg" == *"connection refused"* ]] \
    || [[ "$msg" == *"no such host"* ]] \
    || [[ "$msg" == *"dial tcp"* ]] \
    || [[ "$msg" == *"context deadline"* ]] \
    || [[ "$msg" == *"network is unreachable"* ]]
}

start_tailscale_layer() {
  local ts_bin
  if ! ts_bin="$(find_tailscale)"; then
    echo "Warning: tailscale CLI not found. Bridge will run locally on http://127.0.0.1:${PORT} only."
    return 0
  fi

  if [[ "$USE_USERSPACE_TAILSCALE" == "1" ]]; then
    local tsd_bin
    if ! tsd_bin="$(find_tailscaled)"; then
      echo "ERROR: USE_USERSPACE_TAILSCALE=1 requires 'tailscaled' (run: brew install tailscale)."
      return 1
    fi

    if ! is_pid_running "$TS_PID_FILE"; then
      mkdir -p "$TS_STATE_DIR"
      chmod 700 "$TS_STATE_DIR"
      rm -f "$TS_SOCK_FILE"
      # Unset PORT so tailscaled doesn't bind WireGuard UDP to the bridge's HTTP port via envknob.
      env -u PORT nohup "$tsd_bin" --tun=userspace-networking --statedir="$TS_STATE_DIR" --state="$TS_STATE_FILE" --socket="$TS_SOCK_FILE" >> "$TS_LOG_FILE" 2>&1 </dev/null &
      echo $! > "$TS_PID_FILE"
      for _ in $(seq 1 25); do
        [[ -S "$TS_SOCK_FILE" ]] && break
        sleep 0.2
      done
    fi

    # Wait briefly for tailscaled to finish warming up and reconnecting with its saved state
    # before assuming interactive login is needed.
    local ts_state="" ts_auth_url="" ts_health=""
    for _ in $(seq 1 12); do
      {
        IFS= read -r ts_state || true
        IFS= read -r ts_auth_url || true
        IFS= read -r ts_health || true
      } < <(read_tailscale_state "$ts_bin")
      if [[ "$ts_state" == "Running" || "$ts_state" == "Stopped" ]]; then
        break
      fi
      if [[ "$ts_state" == "NeedsLogin" && -n "$ts_auth_url" ]]; then
        break
      fi
      sleep 0.5
    done

    if [[ "$ts_state" == "Stopped" ]]; then
      echo "Reconnecting userspace Tailscale..."
      ts_cmd "$ts_bin" up --timeout=12s >/dev/null 2>&1 || true
      {
        IFS= read -r ts_state || true
        IFS= read -r ts_auth_url || true
        IFS= read -r ts_health || true
      } < <(read_tailscale_state "$ts_bin")
    elif [[ "$ts_state" == "NeedsLogin" ]]; then
      if is_tailscale_network_error "$ts_health"; then
        echo "Warning: Userspace Tailscale could not reach controlplane.tailscale.com yet (transient network/proxy error)."
        echo "  Detail: ${ts_health}"
        echo "  Bridge is running locally on http://127.0.0.1:${PORT}; tailscaled will keep retrying in the background."
        return 0
      fi
      echo "Userspace Tailscale needs one-time login. Opening auth flow..."
      if ! ts_cmd "$ts_bin" up --timeout=15s; then
        echo "Warning: Userspace Tailscale login did not complete within 15s. Run Start again once login finishes."
        return 0
      fi
      {
        IFS= read -r ts_state || true
        IFS= read -r ts_auth_url || true
        IFS= read -r ts_health || true
      } < <(read_tailscale_state "$ts_bin")
    fi

    if [[ "$ts_state" != "Running" ]]; then
      echo "Warning: Userspace Tailscale is not connected yet (state: ${ts_state:-unknown})."
      if [[ -n "$ts_health" ]]; then
        echo "  Detail: ${ts_health}"
      fi
      echo "  Bridge is running locally on http://127.0.0.1:${PORT}; tailscaled will keep retrying in the background."
      return 0
    fi
  else
    if ! ts_cmd "$ts_bin" status >/dev/null 2>&1; then
      echo "Warning: Tailscale app is not connected yet. Open Tailscale on your Mac (or set USE_USERSPACE_TAILSCALE=1 in $CONFIG_FILE)."
      return 0
    fi
  fi

  local serve_out
  if ! serve_out="$(ts_cmd "$ts_bin" serve --bg "$PORT" 2>&1)"; then
    echo "Warning: tailscale serve returned an error:"
    echo "$serve_out"
  fi
  local url
  url="$(get_tailscale_url "$ts_bin")"
  if [[ -n "$url" ]]; then
    echo "iPhone PWA URL:  $url"
  fi
}

start_bridge() {
  load_config

  local node_bin
  if ! node_bin="$(find_node)"; then
    echo "ERROR: Node.js 22.18+ is required (for built-in TypeScript support) but was not found."
    exit 1
  fi

  if is_pid_running "$BRIDGE_PID_FILE"; then
    echo "Relay bridge is already running (PID $(cat "$BRIDGE_PID_FILE"))."
  else
    echo "Starting Relay bridge on 127.0.0.1:${PORT}..."
    (
      cd "$REPO_DIR"
      nohup "$node_bin" src/index.ts >> "$BRIDGE_LOG_FILE" 2>&1 </dev/null &
      echo $! > "$BRIDGE_PID_FILE"
    )

    local healthy=0
    for _ in $(seq 1 25); do
      if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
        healthy=1
        break
      fi
      if ! is_pid_running "$BRIDGE_PID_FILE"; then
        break
      fi
      sleep 0.2
    done

    if [[ "$healthy" != "1" ]]; then
      echo "ERROR: Bridge failed to become healthy. Recent log output:"
      tail -n 20 "$BRIDGE_LOG_FILE" 2>/dev/null || true
      rm -f "$BRIDGE_PID_FILE"
      exit 1
    fi
    echo "Bridge running (PID $(cat "$BRIDGE_PID_FILE"))."
  fi

  start_tailscale_layer

  echo "Local URL:       http://127.0.0.1:${PORT}"
  echo "Bridge Token:    stored in ${CONFIG_FILE} (chmod 600)"
  echo "Config file:     ${CONFIG_FILE}"
  echo "Logs:            ${BRIDGE_LOG_FILE}"

  # Quick cmux reachability check via authenticated health endpoint
  local health_json
  health_json="$(curl_with_auth "http://127.0.0.1:${PORT}/api/health" 2>/dev/null || true)"
  if echo "$health_json" | grep -q '"cmuxReachable":true'; then
    echo "cmux socket:     CONNECTED"
  else
    echo ""
    echo "NOTE: Bridge is up, but cmux socket is not reachable yet."
    echo "  -> Open cmux -> Settings -> Automation -> Socket Control Mode: password"
    echo "  -> Paste the password into CMUX_SOCKET_PASSWORD= in $CONFIG_FILE"
    echo "  -> Then run Stop and Start again."
  fi
}

stop_process_cleanly() {
  local pid_file="$1"
  local label="$2"
  local pattern="${3:-$(default_pid_pattern "$pid_file")}"
  if ! is_pid_running "$pid_file" "$pattern"; then
    rm -f "$pid_file"
    echo "${label}: not running"
    return 0
  fi

  local pid
  pid="$(cat "$pid_file")"
  if ! pid_matches_pattern "$pid" "$pattern"; then
    rm -f "$pid_file"
    echo "${label}: stale PID file cleared (PID $pid did not match expected process)"
    return 0
  fi
  kill -TERM "$pid" 2>/dev/null || true

  for _ in $(seq 1 25); do
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$pid_file"
      echo "${label}: stopped cleanly (PID $pid)"
      return 0
    fi
    sleep 0.2
  done

  if pid_matches_pattern "$pid" "$pattern"; then
    kill -KILL "$pid" 2>/dev/null || true
    echo "${label}: force-stopped (PID $pid)"
  else
    echo "${label}: PID $pid exited before force-stop"
  fi
  rm -f "$pid_file"
}

stop_bridge() {
  load_config

  stop_process_cleanly "$BRIDGE_PID_FILE" "Relay bridge"

  local ts_bin
  if ts_bin="$(find_tailscale)"; then
    if [[ "$USE_USERSPACE_TAILSCALE" == "1" ]]; then
      if [[ -S "$TS_SOCK_FILE" ]]; then
        ts_cmd "$ts_bin" serve --https=443 off >/dev/null 2>&1 || true
      fi
      stop_process_cleanly "$TS_PID_FILE" "userspace tailscaled"
      rm -f "$TS_SOCK_FILE"
    else
      if ts_cmd "$ts_bin" status >/dev/null 2>&1; then
        ts_cmd "$ts_bin" serve --https=443 off >/dev/null 2>&1 || true
        echo "Tailscale Serve: turned off HTTPS proxy (Tailscale app left running)"
      fi
    fi
  fi
}

status_bridge() {
  load_config
  echo "=== Relay status ==="
  if is_pid_running "$BRIDGE_PID_FILE"; then
    echo "Bridge:          RUNNING (PID $(cat "$BRIDGE_PID_FILE"), port ${PORT})"
  else
    echo "Bridge:          STOPPED"
  fi

  if [[ "$USE_USERSPACE_TAILSCALE" == "1" ]]; then
    if is_pid_running "$TS_PID_FILE"; then
      echo "Tailscale:       USERSPACE RUNNING (PID $(cat "$TS_PID_FILE"))"
    else
      echo "Tailscale:       USERSPACE STOPPED"
    fi
  fi

  local ts_bin
  if ts_bin="$(find_tailscale)"; then
    local url
    url="$(get_tailscale_url "$ts_bin")"
    if [[ -n "$url" ]]; then
      echo "iPhone PWA URL:  $url"
    fi
  fi
  echo "Config file:     $CONFIG_FILE"
  echo "Log file:        $BRIDGE_LOG_FILE"
}

install_desktop() {
  ln -sf "$SCRIPT_DIR/Start cmux Remote.command" "$HOME/Desktop/Start cmux Remote.command"
  ln -sf "$SCRIPT_DIR/Stop cmux Remote.command" "$HOME/Desktop/Stop cmux Remote.command"
  echo "Added Desktop shortcuts:"
  echo "  $HOME/Desktop/Start cmux Remote.command"
  echo "  $HOME/Desktop/Stop cmux Remote.command"
}

install_autostart() {
  load_config
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.cmux.remote-bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${SCRIPT_DIR}/cmux-remote.sh</string>
    <string>start</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${STATE_DIR}/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>${STATE_DIR}/launchd.err.log</string>
</dict>
</plist>
EOF
  launchctl unload "$PLIST_PATH" 2>/dev/null || true
  launchctl load "$PLIST_PATH"
  echo "Installed macOS login auto-start:"
  echo "  $PLIST_PATH"
}

uninstall_autostart() {
  if [[ -f "$PLIST_PATH" ]]; then
    launchctl unload "$PLIST_PATH" 2>/dev/null || true
    rm -f "$PLIST_PATH"
    echo "Removed macOS login auto-start."
  else
    echo "Auto-start is not installed."
  fi
}

caffeinate_cmd() {
  load_config
  if ! is_pid_running "$BRIDGE_PID_FILE"; then
    echo "Bridge is not running." >&2
    exit 1
  fi
  local mode="${1:-status}"
  case "$mode" in
    on|true|1)
      curl_with_auth "http://127.0.0.1:${PORT}/api/caffeinate" \
        -X POST \
        -H "Content-Type: application/json" \
        -d '{"enabled":true}'
      echo
      ;;
    off|false|0)
      curl_with_auth "http://127.0.0.1:${PORT}/api/caffeinate" \
        -X POST \
        -H "Content-Type: application/json" \
        -d '{"enabled":false}'
      echo
      ;;
    status)
      curl_with_auth "http://127.0.0.1:${PORT}/api/caffeinate"
      echo
      ;;
    *)
      echo "Usage: $0 caffeinate {on|off|status}" >&2
      exit 1
      ;;
  esac
}

restart_bridge() {
  load_config

  stop_process_cleanly "$BRIDGE_PID_FILE" "Relay bridge"

  # Keep an already-running userspace tailscaled alive across bridge restarts so we don't
  # drop the Tailscale session or force a cold controlplane reconnect. Only stop an orphaned
  # userspace daemon if userspace mode was just disabled.
  if [[ "$USE_USERSPACE_TAILSCALE" != "1" ]] && is_pid_running "$TS_PID_FILE"; then
    local ts_bin
    if ts_bin="$(find_tailscale)" && [[ -S "$TS_SOCK_FILE" ]]; then
      "$ts_bin" --socket="$TS_SOCK_FILE" serve --https=443 off >/dev/null 2>&1 || true
    fi
    stop_process_cleanly "$TS_PID_FILE" "userspace tailscaled"
    rm -f "$TS_SOCK_FILE"
  fi

  start_bridge
}

case "${1:-status}" in
  start) start_bridge ;;
  stop) stop_bridge ;;
  restart) restart_bridge ;;
  status) status_bridge ;;
  status-json) status_json ;;
  pair-url) pair_url_json ;;
  caffeinate)
    shift
    caffeinate_cmd "${1:-status}"
    ;;
  set-config)
    shift
    set_config_value "$@"
    ;;
  install-desktop) install_desktop ;;
  install-autostart) install_autostart ;;
  uninstall-autostart) uninstall_autostart ;;
  *)
    echo "Usage: $0 {start|stop|restart|status|status-json|pair-url|caffeinate on|off|status|set-config KEY [VAL|--stdin]|install-desktop|install-autostart|uninstall-autostart}"
    exit 1
    ;;
esac
