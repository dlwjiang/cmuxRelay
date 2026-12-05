<div align="center">

<img src="public/icon-512.png" alt="Relay" width="76" height="76" style="border-radius: 18px;" />

# Relay

**Monitor and steer local `cmux` coding agents from your iPhone over Tailscale.**

[Install](#install) &nbsp;·&nbsp; [Scope & Tradeoffs](#scope--tradeoffs) &nbsp;·&nbsp; [How It Works](#how-it-works) &nbsp;·&nbsp; [Configuration](#configuration)

<br />

<img src="docs/assets/relay-hero.png" alt="Relay — iPhone PWA light and dark mode screenshots" width="100%" />

</div>

<br />

Relay is a private iPhone remote for the `cmux` workspaces already open on your Mac—not a replacement terminal or a cloud agent harness. It runs a zero-dependency Node bridge and a small Swift menu bar app locally, exposing your sessions as an installable iOS PWA over Tailscale with no cloud relay and no `node_modules`.

---

## Install

Requires macOS (`swiftc`), [cmux](https://cmux.dev), [Tailscale](https://tailscale.com), and Node 22.18+.

```bash
git clone https://github.com/<your-username>/cmux-relay.git
cd cmux-relay
npm run build:app && open macos/build/Relay.app
```

1. In **cmux → Settings → Automation**, set **Socket Control Mode** to **`password`** and enter it once in **Relay → Settings**.
2. Click **Relay** in the menu bar → **Pair iPhone (QR)** → scan on your iPhone → **Share → Add to Home Screen**.

To preview the UI locally without `cmux`:

```bash
npm run start:mock
```

---

## What It Does

* **Agent-first workspace view:** Separates coding agents (`claude`, `codex`, `agy`, `gemini`) from dev servers and directory shells, showing live active-agent and surface counts per workspace.
* **Live activity detection:** Probes agent terminals directly (spinners, output deltas, prompt signatures) so busy sessions show up accurately even when CLI hooks miss, and clears stale `Running` states automatically.
* **Built for terminal scrollback:** Pull **up** at the bottom of a terminal to refresh without scrolling to the top, pinch to resize terminal text, and toggle macOS `caffeinate` from your phone so unattended runs don't sleep.
* **Readable plain-text screens:** Client-side semantic highlighting colors model names, effort/mode tokens (`high`, `xhigh`, `auto`, `plan`, `yolo`), slash commands, status markers, and git diff hunks without shifting monospace columns.

---

## Scope & Tradeoffs

Relay is built for one specific workflow: you already live in `cmux` on macOS, run multiple CLI coding agents (`claude`, `codex`, `agy`, `gemini`, etc.) across workspaces, and want a fast, private way to check on them and reply from your phone without changing how you work at your desk.

**Why Relay**
* **Zero workflow migration:** Attaches directly to your existing `cmux` workspaces and panes—no switching terminals, no wrapping commands, and no moving agents into a separate harness.
* **Agent-agnostic & private:** Works with any CLI running in a `cmux` surface over your own Tailnet, with zero cloud relays and zero npm dependencies.

**Intentional limitations (and when to use something else)**
* **Not a full PTY emulator:** `cmux` exposes plain-text screen captures (`read-screen` strips ANSI), which Relay augments with client-side highlighting. That's great for reading and steering coding agents, but not for interactive TUIs like `vim` or `htop`. If you want a native `libghostty` terminal with true PTY fidelity, detached sessions, and a native iOS app, use **Rex**.
* **PWA, not a native App Store app:** Installs from Safari with no build or App Store friction, but doesn't provide native iOS lock-screen push notifications or structured worktree/PR diff UIs. If you want an agent control plane with worktrees, structured reviews, or native mobile push, look at **T3 Code** or **Happy**.
* **macOS + `cmux` + Tailscale only:** Sessions live inside your running `cmux` instance on macOS (no Linux host or headless server). If you don't use `cmux` and want raw browser PTY access to individual commands, look at **VibeTunnel**; if you only use Claude Code and prefer an official hosted relay, use **Claude Remote Control**.

---

## How It Works

```mermaid
flowchart LR
  Phone["iPhone PWA"] <-- "Persistent SSE +<br/>Line Deltas (Tailscale HTTPS)" --> Bridge["Node Bridge<br/>127.0.0.1:4380"]
  MenuBar["Relay.app (Swift)"] -- "Loopback & QR Pairing" --> Bridge
  Bridge -- "Unix Socket JSON-RPC" --> Cmux["cmux"]
  Bridge --> Caff["caffeinate"]
```

### Latency & Transport
* **Direct Unix socket RPC:** Talks directly to `cmux`'s local Unix socket (`src/cmux-socket.ts`) for reads and `events.stream` instead of spawning CLI subprocesses per poll.
* **Persistent SSE with in-place switching:** Changing workspaces or surfaces retargets a single SSE connection via `/api/events/select` rather than reconnecting.
* **Rolling-window line deltas:** Computes line-level splice diffs (`src/screen-delta.ts`) for spinner updates and scrollback shifts, falling back to full snapshots on large redraws or backpressure.
* **Interactive priority lanes:** A shared `ConcurrencyLimiter` (`src/limiter.ts`) reserves lanes for user writes and active reads ahead of background probes, followed by a short targeted burst poll on the active surface after input.
* **Minimal wire overhead:** Precompressed static assets (`br`/`gzip`) with `ETag`/`304`, content-hashed state revisions, adaptive idle backoff, and clean-repo diff skipping.

### Security & Isolation
* **Private & fail-closed:** Binds to `127.0.0.1` behind `tailscale serve`. Fails closed unless `BRIDGE_TOKEN` is set; rejects non-loopback header-only setups at startup.
* **Single-use QR pairing → revocable cookies:** Pairing codes are minted on loopback and exchanged for TTL-bounded `HttpOnly; SameSite=Strict` session cookies. Logout revokes active SSE streams immediately.
* **Defensive defaults:** Strict `Host` / `Origin` / `Sec-Fetch-Site` checks, per-peer login rate limiting, `realpath`-checked static allowlist, env-only socket auth (never in `argv`), and monotonic `selectionGen` / `screen.rev` guards so late responses from another surface can never arm controls.
* **VPN coexistence:** Includes a userspace `tailscaled` mode for Macs running Clash, Surge, or Shadowrocket — see [docs/VPN_TAILSCALE_GUIDE.md](docs/VPN_TAILSCALE_GUIDE.md).

---

## Configuration

<details>
<summary>Manual CLI startup &amp; environment variables</summary>

<br />

Run the bridge directly without the menu bar app:

```bash
CMUX_SOCKET_PASSWORD="your-cmux-password" \
BRIDGE_TOKEN="$(openssl rand -hex 24)" \
npm start
```

Expose over Tailscale HTTPS:

```bash
tailscale serve --bg 4380
```

| Variable | Default | Description |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | Bind address (keep loopback with `tailscale serve`) |
| `PORT` | `4380` | Local HTTP port |
| `CMUX_BIN` | `/Applications/cmux.app/Contents/Resources/bin/cmux` | Path to `cmux` CLI |
| `CMUX_SOCKET_PATH` | *(auto-discovered)* | Custom `cmux` socket path |
| `CMUX_SOCKET_PASSWORD` | *(unset)* | Password for `cmux` socket `password` mode |
| `BRIDGE_TOKEN` | *(required in real mode)* | Shared secret for login / Bearer auth |
| `ALLOW_INSECURE_OPEN` | `0` | Set to `1` to disable auth in real mode |
| `ALLOW_TAILSCALE_HEADER` | `1` | Trust `Tailscale-User-Login` from loopback `tailscale serve` |
| `ALLOWED_TAILSCALE_USERS` | *(unset)* | Comma-separated Tailscale logins (`you@example.com`) |
| `ALLOWED_HOSTS` | *(unset)* | Extra allowed `Host` headers beyond loopback and `*.ts.net` |
| `COOKIE_SECURE` | `auto` | `auto`, `true`, or `false` |
| `SCREEN_POLL_MS` | `900` | Active screen poll interval (ms) |
| `SCREEN_IDLE_POLL_MS` | `2500` | Idle backoff poll interval (ms) |
| `STATE_POLL_MS` | `3000` | Fallback workspace sync interval (ms) |
| `MAX_SSE_CLIENTS` | `16` | Global SSE connection limit |
| `MAX_SSE_PER_IDENTITY` | `6` | Per-session/IP SSE connection limit |
| `MOCK_MODE` | `0` | Run with simulated workspaces |

</details>

<details>
<summary>Tests</summary>

<br />

```bash
npm test
```

</details>

---

[VPN & Tailscale Coexistence](docs/VPN_TAILSCALE_GUIDE.md) &nbsp;·&nbsp; [MIT License](LICENSE)
