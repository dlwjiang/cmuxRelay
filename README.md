<div align="center">

<img src="public/icon-512.png" alt="Relay" width="76" height="76" style="border-radius: 18px;" />

# Relay

### Your `cmux` coding agents, in your pocket.

Monitor, read, and steer local Claude Code, Codex, Gemini, and Antigravity sessions from your iPhone over Tailscale—private, zero-dependency, and enhanced with optional local AI terminal parsing via [TermPrism v5](https://huggingface.co/dlwj/termprism-v5).

[Features](#what-makes-relay-different) &nbsp;·&nbsp; [TermPrism v5](#meet-termprism-v5) &nbsp;·&nbsp; [Setup Guide](#setup-guide) &nbsp;·&nbsp; [Architecture](#architecture--how-it-works) &nbsp;·&nbsp; [Configuration](#configuration--reference)

<br />

<img src="docs/assets/relay-hero.png" alt="Relay — iPhone PWA light and dark mode screenshots" width="100%" />

</div>

<br />

## Why Relay?

You kick off three coding agents in `cmux` on your Mac and step away for coffee, a walk, or the couch. You want to see what finished, answer a confirmation prompt, or nudge an agent forward—**without** migrating to a cloud harness, paying for a hosted relay, or squinting at an 80-column monospace wall mangled onto a phone screen.

**Relay** attaches directly to the `cmux` workspaces already running on your Mac and exposes them as an installable iPhone web app over your private Tailscale network:

* **Zero workflow migration:** Keep working in `cmux` on macOS exactly as you do today.
* **Zero cloud, zero `node_modules`:** Runs as a lightweight local Node bridge + native Swift menu bar app. Nothing leaves your Mac and your personal Tailnet.
* **Built for reading & steering agents on mobile:** From live activity detection and iOS Home Screen badges to an instant **Classic | Prism** neural view that turns raw CLI output into readable mobile blocks.

---

## What Makes Relay Different

* **Agent-first mission control:** Automatically separates coding agents (`claude`, `codex`, `agy`, `gemini`) from dev servers and plain shells, with live active-agent counts per workspace.
* **Real live activity detection:** Probes agent surfaces directly (spinners, output deltas, prompt signatures) so running sessions show up accurately even when CLI hooks miss, and stale `Running` indicators clear automatically.
* **Designed for one-handed phone use:**
  * Quick raw-keys bar (`Ctrl+C`, `Esc`, arrows, `Enter`) right above the composer.
  * Pull **up** at the bottom of a terminal to refresh scrollback without scrolling all the way back to the top.
  * Pinch to zoom terminal typography smoothly across both Classic and Prism views.
  * Remote **Caffeinate** toggle in the header so unattended agent runs don't put your Mac to sleep.
* **iOS Home Screen notifications & badge counts:** Add Relay to your iPhone Home Screen from Safari to receive Web Push alerts and app-icon badge counts when agents finish or wait for input.
* **Instant Classic | Prism toggle:** Switch cleanly between semantic-highlighted plain monospace and structured mobile blocks whenever you want.

---

## Meet TermPrism v5

Raw terminal output is great on a 27-inch monitor and miserable on a phone—hard-wrapped prose, repeated tool headers, noisy HTTP logs, and sprawling thinking blocks bury the actual answer.

Relay ships with built-in support for **[TermPrism v5](https://huggingface.co/dlwj/termprism-v5)**, a tiny **2.9 MB** quantized ONNX neural network that runs **100% locally on your Mac** (never in the cloud, never draining your phone's battery):

* **Unwraps agent prose** so replies flow naturally at mobile width.
* **Collapses thinking traces & verbose tool chrome** into clean expandable cards (preserving open/closed state across live updates).
* **Coalesces repetitive HTTP and heartbeat logs** into compact summaries.
* **Renders native mobile diffs, progress bars, and tables** instead of broken ASCII wrapping.
* **Zero-bloat packaging:** Only 99 KB of text runtime/tokenizer lives in this git repo (`vendor/termprism/`). The SHA-256 verified ONNX model + ONNX Runtime WASM download on demand the first time you tap **Prism** (or ahead of time via one CLI command).

---

## Scope & Tradeoffs

Relay is intentionally focused on one workflow: you already use `cmux` on macOS with CLI coding agents and want a fast, private iPhone remote.

| If you want… | Best fit |
| :--- | :--- |
| A zero-migration iPhone remote for your existing `cmux` workspaces, private over Tailscale, with optional local AI readability (**TermPrism v5**) | **Relay** (this repo) |
| A full `libghostty` PTY emulator for interactive TUIs (`vim`, `htop`) with detached sessions and a native iOS app | **Rex** |
| An agent control plane with structured git worktrees and PR review UIs | **T3 Code** / **Happy** |
| Raw browser PTY access to individual commands without `cmux` | **VibeTunnel** |
| An official hosted remote specifically for Claude Code | **Claude Remote Control** |

*Note: `cmux`'s `read-screen` API returns plain-text snapshots (stripping ANSI escape sequences). Relay enhances them with client-side highlighting in Classic mode and local neural structuring in Prism mode—ideal for coding agents, not intended for full-screen interactive TUIs.*

---

<br />

# Setup Guide

Everything you need to install, pair, and customize Relay—whether you just want the menu bar app running in 3 minutes or want to inspect and tune the bridge yourself.

## Prerequisites

1. **macOS 13+** with Xcode Command Line Tools (`swiftc` — if missing, run `xcode-select --install`).
2. **Node.js `22.18+`** (check with `node -v` — Relay uses Node's built-in TypeScript execution and has zero npm dependencies, so you do **not** run `npm install`).
3. **[cmux](https://cmux.com)** installed and running on your Mac.
4. **[Tailscale](https://tailscale.com)** installed and signed into the same Tailnet on both your Mac and your iPhone, with **MagicDNS** and **HTTPS Certificates** enabled in the [Tailscale Admin Console](https://login.tailscale.com/admin/dns).

> **Just want to preview the UI first?** Skip `cmux` and Tailscale and run `npm run start:mock`, then open `http://127.0.0.1:4380` in your browser.

---

## Step 1 — Clone & Build the Menu Bar App

```bash
git clone https://github.com/dlwjiang/cmuxRelay.git
cd cmuxRelay
npm run build:app
open macos/build/Relay.app
```

Optional install shortcuts:

```bash
# Copy Relay.app into /Applications
./scripts/build-macos-app.sh --install-applications

# Or add a symlink on your Desktop
./scripts/build-macos-app.sh --install-desktop
```

*Note: `Relay.app` reads the bridge source directly from your cloned repo path (`CmuxRepoPath` in its `Info.plist`). Keep the repo folder in place, and re-run `npm run build:app` if you move it.*

---

## Step 2 — Enable `cmux` Socket Control

1. Open **cmux → Settings → Automation**.
2. Set **Socket Control Mode** to **`password`** and set a password.
3. Click the **Relay** icon in your macOS menu bar → **Settings → Set cmux Socket Password…** (or click the **Fix: Set cmux Socket Password…** shortcut shown at the top of the menu), paste that password, and click **Save & Restart**.

Relay auto-starts on launch, generates a strong `BRIDGE_TOKEN`, runs the local Node server on `127.0.0.1:4380`, and publishes it privately over your Tailnet via `tailscale serve`.

> **Tip for `cmux` `:port` badges:** Switching `cmux` to Socket Control Mode = `password` disables `cmux`'s built-in zsh port-badge hook on some versions. If your purple `:3000` / `:8765` badges stop appearing in new panes, see [cmux-dark-trench (`--with-zsh-ports`)](https://github.com/dlwjiang/cmux-dark-trench#1-socket-control-mode--password-breaks-purple-port-badges-ttynil-ports).

---

## Step 3 — Pair Your iPhone & Install as a PWA

1. Click **Relay** in the macOS menu bar → **Pair iPhone (QR Code)…**.
2. Scan the QR code with your iPhone Camera and open the link in Safari.
   * The single-use pairing code exchanges automatically for an `HttpOnly` session cookie over your private Tailscale HTTPS URL.
3. In Safari, tap **Share → Add to Home Screen** to install **Relay**.
   * Launching from the Home Screen gives you full-screen mode, iOS Web Push alerts, and Home Screen badge counts.

---

## Step 4 — Enable TermPrism v5 (Optional)

You have two ways to enable the **Prism** toggle:

* **Zero-setup (in the app):** Tap **Prism** in the terminal toolbar. On first use, Relay automatically downloads and SHA-256 verifies the `v5-tiny` model (`2.9 MB`) and ONNX Runtime WebAssembly files (`14 MB`) into `~/.local/share/cmux-remote/termprism`, loads the engine on your Mac, and switches the view.
* **Pre-download via CLI:**

```bash
# Default fast model (v5-tiny, 2.9 MB)
npm run setup:termprism

# Optional alternate models (v4-tiny, v3-tiny, or v3-small)
npm run setup:termprism -- --model v3-small
```

To use a different model at runtime, set `TERMPRISM_MODEL` when starting the bridge (see [Configuration](#configuration--reference)).

---

## Headless / CLI Mode (Without the Menu Bar App)

If you prefer managing the bridge from a terminal, `launchd`, or SSH instead of `Relay.app`:

```bash
CMUX_SOCKET_PASSWORD="your-cmux-password" \
BRIDGE_TOKEN="$(openssl rand -hex 24)" \
npm start
```

Expose the loopback bridge over your Tailnet with HTTPS:

```bash
tailscale serve --bg 4380
```

> **Using Clash, Surge, or Shadowrocket on macOS?** System VPNs can conflict with Tailscale's TUN interface. Relay includes a userspace `tailscaled` setup — see [docs/VPN_TAILSCALE_GUIDE.md](docs/VPN_TAILSCALE_GUIDE.md).

---

# Architecture & How It Works

```mermaid
flowchart LR
  Phone["iPhone PWA<br/>(Classic | Prism)"] <-- "Persistent SSE +<br/>Line Deltas (Tailscale HTTPS)" --> Bridge["Node Bridge<br/>127.0.0.1:4380"]
  MenuBar["Relay.app (Swift)"] -- "Loopback Control<br/>& QR Pairing" --> Bridge
  Bridge -- "Unix Socket<br/>JSON-RPC" --> Cmux["cmux"]
  Bridge -- "Local ONNX WASM<br/>(Lazy-Loaded)" --> Prism["TermPrism v5"]
  Bridge --> Caff["macOS caffeinate"]
```

### TermPrism v5: Where It Runs, Size & Speed

* **Where it runs:** Locally on your Mac inside the Node.js bridge process ([`src/termprism.ts`](src/termprism.ts)) using ONNX Runtime WebAssembly (`ort-wasm-simd-threaded.wasm`). Your iPhone never downloads the model or runs inference—it only receives compact structured JSON blocks over SSE (`event: prism`).
* **Disk footprint:**
  * **In git:** `99 KB` of plain text ([`vendor/termprism/termprism_runtime.mjs`](vendor/termprism/termprism_runtime.mjs) + [`vendor/termprism/tokenizer.json`](vendor/termprism/tokenizer.json)).
  * **Downloaded locally (SHA-256 verified):** `2.9 MB` (`termprism_v5_tiny_int8.onnx`, default) from [`dlwj/termprism-v5`](https://huggingface.co/dlwj/termprism-v5) (or optional `v4-tiny` / `v3-tiny` / `v3-small`), plus `14 MB` for `onnxruntime-web@1.31.1` WASM files (~17 MB total).
* **Measured performance (Apple Silicon, `tiny`, 200 dense lines / ~3,000 tokens):**
  * **Classic mode (Prism off):** `0 MB` RAM, `0%` CPU (strictly lazy-loaded).
  * **Cold start (first Prism toggle):** ~200 ms WASM/model init + first parse (~760 ms total).
  * **Warm full parse (new tab):** ~65 ms per 512-token window (~65–130 ms for a typical 50-line screen; ~530 ms for 200 dense lines).
  * **Live incremental update:** **~45 ms** (`TermPrismStream` caches unchanged sliding windows and only re-runs the new tail window).
  * **Unchanged screen / toggling back:** **< 0.1 ms** (hash-based LRU cache hit).
  * **Active RAM overhead:** ~275 MB RSS while loaded, single-threaded (`numThreads = 1`) with SSE backpressure coalescing so bursts of terminal output never queue up.
* **Asset lookup order:** `TERMPRISM_DIR` (if explicitly set) → `~/.local/share/cmux-remote/termprism` → `Relay.app/Contents/Resources/termprism`.

### Latency & Transport

* **Direct Unix socket RPC:** Speaks JSON-RPC directly to `cmux`'s local Unix socket ([`src/cmux-socket.ts`](src/cmux-socket.ts)) for reads and `events.stream`, avoiding subprocess spawning on every poll.
* **Single persistent SSE connection:** Switching workspaces, tabs, or `Classic | Prism` retargets your active SSE stream in place via `POST /api/events/select` rather than tearing down and reconnecting.
* **Rolling-window line deltas:** Computes line-level splice diffs ([`src/screen-delta.ts`](src/screen-delta.ts)) for spinner ticks and appended lines, falling back cleanly to full snapshots on big redraws or backpressure.
* **Interactive priority lanes:** A shared `ConcurrencyLimiter` ([`src/limiter.ts`](src/limiter.ts)) reserves lanes for user writes and active reads ahead of background workspace probes, followed by a short targeted burst poll right after you send input.
* **Low mobile bandwidth:** Precompressed static assets (`br`/`gzip`) with `ETag`/`304`, content-hashed state revisions, adaptive idle backoff, and clean-repo diff skipping.

### Security & Isolation

* **Private & fail-closed:** Binds to `127.0.0.1` behind `tailscale serve`. Refuses to start in real mode without `BRIDGE_TOKEN` (unless `ALLOW_INSECURE_OPEN=1` is explicitly set) and rejects non-loopback header-only auth at startup.
* **Single-use QR pairing → revocable cookies:** Pairing codes are minted on loopback and exchanged for TTL-bounded `HttpOnly; SameSite=Strict` cookies. Logging out revokes active SSE streams immediately.
* **Defensive defaults:** Strict `Host` / `Origin` / `Sec-Fetch-Site` checks, per-peer login rate limiting, `realpath`-checked static file allowlist, env-only `cmux` socket auth (never passed on `argv`), and monotonic `selectionGen` / `screen.rev` guards so stale responses from a previous tab can never overwrite or arm controls.

---

# Configuration & Reference

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | Bind address (keep loopback when behind `tailscale serve`) |
| `PORT` | `4380` | Local HTTP port |
| `CMUX_BIN` | `/Applications/cmux.app/Contents/Resources/bin/cmux` | Path to `cmux` CLI |
| `CMUX_SOCKET_PATH` | *(auto-discovered)* | Custom `cmux` Unix socket path |
| `CMUX_SOCKET_PASSWORD` | *(unset)* | Password for `cmux` socket `password` mode |
| `BRIDGE_TOKEN` | *(required in real mode)* | Shared secret for login / Bearer auth |
| `ALLOW_INSECURE_OPEN` | `0` | Set to `1` to disable auth in real mode (not recommended) |
| `ALLOW_TAILSCALE_HEADER` | `1` | Trust `Tailscale-User-Login` from loopback `tailscale serve` |
| `ALLOWED_TAILSCALE_USERS` | *(unset)* | Comma-separated allowlist of Tailscale logins (`you@example.com`) |
| `ALLOWED_HOSTS` | *(unset)* | Extra allowed `Host` headers beyond loopback and `*.ts.net` |
| `COOKIE_SECURE` | `auto` | `auto`, `true`, or `false` |
| `SCREEN_POLL_MS` | `350` | Active surface poll interval (ms) |
| `SCREEN_IDLE_POLL_MS` | `1100` | Idle backoff poll interval (ms) |
| `STATE_POLL_MS` | `3000` | Fallback workspace sync interval (ms) |
| `MAX_SSE_CLIENTS` | `16` | Global concurrent SSE connection limit |
| `MAX_SSE_PER_IDENTITY` | `6` | Per-session/IP concurrent SSE connection limit |
| `TERMPRISM_DIR` | `~/.local/share/cmux-remote/termprism` | Directory for TermPrism ONNX & ORT WASM assets |
| `TERMPRISM_MODEL` | `v5-tiny` | TermPrism model variant (`v5-tiny` default, `v4-tiny`, `v3-tiny`, or `v3-small`) |
| `PUSH_STATE_PATH` | *(app data dir)* | Custom path for persisted Web Push subscriptions / VAPID keys |
| `SESSION_STATE_PATH` | *(app data dir)* | Custom path for persisted session store |
| `MOCK_MODE` | `0` | Run with simulated workspaces and agents (`npm run start:mock`) |

## Project Layout

```text
src/
  server.ts          # HTTP API, SSE streaming, auth, rate limiting, Prism endpoints
  cmux.ts            # Workspace/surface polling, activity heuristics, command dispatch
  cmux-socket.ts     # Direct cmux Unix socket JSON-RPC client
  termprism.ts       # Lazy local ONNX Runtime WASM manager, stream/LRU caches
  screen-delta.ts    # Line-level splice diff engine for low-bandwidth updates
  push.ts            # Zero-dependency Web Push (VAPID + RFC 8291 encryption)
  config.ts          # Environment config & fail-closed startup validation
public/
  index.html         # Mobile PWA shell & Classic | Prism toolbar
  app.js             # SSE client, Classic highlighter, TermPrism block renderer, gestures
  styles.css         # Light & dark mobile themes
  sw.js              # Service worker (offline cache, push notifications, app badge)
macos/
  CmuxRemoteMenu.swift   # Native Swift menu bar app & QR pairing window
scripts/
  build-macos-app.sh     # Compiles macos/build/Relay.app with swiftc
  setup-termprism.mjs    # SHA-256 verified TermPrism model + ORT WASM downloader
vendor/termprism/        # Lightweight TermPrism JS runtime & tokenizer (99 KB)
tests/                   # Node built-in test runner suite (zero dependencies)
```

## Troubleshooting

<details>
<summary><strong>Common setup issues &amp; quick fixes</strong></summary>

<br />

* **Node fails to run `.ts` files:** Ensure you're on **Node 22.18+** (`node -v`). Earlier Node 22 releases required `--experimental-strip-types` or didn't support native TypeScript execution.
* **iPhone can't reach the QR URL:** Confirm both your Mac and iPhone are connected to the same Tailscale account, and that **MagicDNS** + **HTTPS Certificates** are enabled in your Tailscale Admin Console. Run `tailscale serve status` on your Mac to verify port `4380` is mapped.
* **Running Clash, Surge, or Shadowrocket on your Mac:** Follow [docs/VPN_TAILSCALE_GUIDE.md](docs/VPN_TAILSCALE_GUIDE.md) to run Tailscale in userspace mode alongside your proxy.
* **`cmux` shows empty workspaces or socket auth errors:** Verify **cmux → Settings → Automation → Socket Control Mode** is set to **`password`** and matches the password saved in **Relay → Settings → Set cmux Socket Password…** (or `CMUX_SOCKET_PASSWORD`).
* **No iOS push notifications or Home Screen badges:** Apple requires the site to be opened from the **Home Screen icon** (Safari → Share → Add to Home Screen) over HTTPS, not inside a normal Safari tab.
* **TermPrism download fails on a restricted network:** Pre-fetch manually via `npm run setup:termprism` on a network with access to `huggingface.co` and `cdn.jsdelivr.net`, or place the verified files in a custom folder and point `TERMPRISM_DIR` to it.

</details>

## Testing & Development

No build step or package installation is needed for the Node bridge or PWA:

```bash
# Run the full test suite (unit, protocol, security, and local TermPrism inference)
npm test

# Start the bridge with mock workspaces for fast UI iteration
npm run start:mock
```

---

[VPN & Tailscale Coexistence](docs/VPN_TAILSCALE_GUIDE.md) &nbsp;·&nbsp; [TermPrism v5 on Hugging Face](https://huggingface.co/dlwj/termprism-v5) &nbsp;·&nbsp; [MIT License](LICENSE)
