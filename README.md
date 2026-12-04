<div align="center">

<img src="public/icon-512.png" alt="Relay for cmux icon" width="84" height="84" style="border-radius: 20px;" />

# Relay for cmux

**A calm, tactile iPhone companion and macOS menu bar bridge for steering local AI coding agents over Tailscale.**

Zero npm dependencies &nbsp;·&nbsp; Stock Node 22.18+ / 24+ &nbsp;·&nbsp; Native Swift Menu Bar App &nbsp;·&nbsp; Audited by GPT-6.2-Astra

[Quick Start](#quick-start) &nbsp;·&nbsp; [Mobile Craft](#designed-for-a-thumb-not-a-shrunk-desktop) &nbsp;·&nbsp; [Engineering & Audit](#engineering--security-optimizations) &nbsp;·&nbsp; [Architecture](#architecture) &nbsp;·&nbsp; [Configuration](#configuration)

<br />

<img src="docs/assets/relay-hero.jpg" alt="Relay for cmux — Light mode team roster, Dark mode live terminal with semantic model highlighting, and macOS menu bar QR pairing" width="100%" />

</div>

<br />

Stepping away from your Mac shouldn't mean guessing whether your coding agents finished, stalled on a prompt, or let your laptop fall asleep. **Relay** pairs a whisper-quiet local bridge on your Mac with a native-feeling iOS Progressive Web App over your private Tailnet—so you can glance at every workspace, inspect live color-coded terminal output, keep your Mac awake, and steer `claude`, `codex`, `agy`, or `gemini` from anywhere.

No cloud relay. No third-party servers. No `node_modules`.

---

## Quick Start

### 1. Build & launch the macOS menu bar app
Requires macOS with Xcode Command Line Tools (`swiftc`), [cmux](https://cmux.dev), and Node 22.18+ (or Node 24+).

```bash
git clone https://github.com/<your-username>/cmux-relay.git
cd cmux-relay
npm run build:app && open macos/build/Relay.app
```

> **Preview without cmux:** Run `npm run start:mock` and open `http://127.0.0.1:4380` to explore the full UI with simulated agents.

### 2. Enable cmux socket access
In **cmux → Settings → Automation**, set **Socket Control Mode** to **`password`** (or allow local automation) and paste the password once in **Relay → Settings** in your menu bar.

### 3. Scan once on iPhone
Click the **Relay** icon in your Mac menu bar → **Pair iPhone (QR)** → scan with your iPhone camera → tap **Share → Add to Home Screen**.

Relay generates a single-use pairing code over your private Tailscale HTTPS URL, exchanges it for a revocable `HttpOnly` session cookie, and scrubs the URL automatically.

---

## Designed for a Thumb, Not a Shrunk Desktop

Most mobile terminal tools cram a 120-column desktop window onto glass. Relay strips away visual noise and leans into physical iOS affordances.

| Affordance | How it feels |
| :--- | :--- |
| **Pull-Up & Pull-Down Refresh** | You spend 95% of your time at the bottom of a terminal. Drag **up** past the bottom (or **down** from the top) for a rubber-banded refresh that syncs both screen output and workspace state. |
| **Native iOS Gestures** | Left-edge swipe-back (`38px` guard) with layered parallax transition, two-finger **pinch-to-zoom** terminal typography with a live floating pixel HUD, and zero accidental Safari input zoom. |
| **Model & Keyword Highlighting** | Client-side semantic highlighter gives flagship models distinct brand treatments (**Gemini 4 Neon** cyan-violet glow, **Gemini 4 Carbon**, **Claude Opus/Sonnet**, **GPT-6.2 Astra/Sol**, **GPT-5**, **DeepSeek**, **Qwen**, **Llama**, **Grok**, **Mistral**) and zero-width-shift inline tints for `high`, `xhigh`, `auto`, `plan`, `yolo`, slash commands, spinners, and hunk-aware diffs—preserving TUI column alignment. |
| **Agent-First Hierarchy** | Surfaces are classified into **coding agents**, **dev servers**, and **directory shells**. Agents sit front-and-center in the switcher; home rows show live active-agent and surface counts (`1 active · 4 surfaces`) instead of clutter. |
| **One-Tap Mac Caffeinate** | Toggle macOS `caffeinate` directly from your iPhone header or the Mac menu bar so long unattended runs never stall when your Mac tries to sleep. |
| **Seamless Light & Dark Modes** | Dynamic `<meta name="theme-color">` repainting keeps the iPhone status bar and Dynamic Island flush with the app chrome in both themes. |

---

## Engineering & Security Optimizations

Relay underwent **independent staff-level security, concurrency, and performance audits by `gpt-6.2-astra` (`high`)**, resolving **30+ findings** and driving a full transport and protocol optimization pass. See [docs/ASTRA_AUDIT.md](docs/ASTRA_AUDIT.md) for the full remediation log.

### Transport & Performance
* **Direct Unix socket JSON-RPC:** Connects straight to `cmux`'s local Unix domain socket (`src/cmux-socket.ts`) for reads and `events.stream`—eliminating per-poll CLI process spawns while strictly enforcing auth errors without unsafe CLI fallback.
* **Single persistent SSE with live retargeting:** Switching workspaces or surfaces updates the watched target in-place via `/api/events/select` (with monotonic `selectionGen` and ownership isolation) instead of tearing down and reconnecting the stream.
* **Line-level rolling-window screen deltas:** Sends compact splice deltas (`screen_delta` in `src/screen-delta.ts`) for spinner ticks and rolling scrollback shifts using multi-line anchor matching, automatically falling back to full snapshots on large redraws or backpressure resets.
* **Interactive lane reservation:** A priority-aware `ConcurrencyLimiter` (`src/limiter.ts`) reserves dedicated interactive lanes so taps (`send`, `key`, active reads) preempt background probes—paired with targeted post-mutation burst polling on *only* the active surface so echoes feel instant.
* **Non-blocking initial paint & deduplication:** Initial SSE state delivers immediately without blocking on slow background probes, `canonicalActivityTail` matches lightweight 35-line probes against 200-line captures, static PWA assets ship precompressed (`br`/`gzip`) with `ETag`/`304`, and clean Git repos skip redundant diff spawns.
* **Live activity probing & self-healing status:** Probes agent terminals directly (Braille spinners, output deltas, prompt signatures) so busy agents show live status even when CLI hooks miss—and automatically clears stale `Running` pills after 30s of verified inactivity.

### Security & Reliability (Fail-Closed by Default)
* **Private-by-design network boundary:** Binds strictly to `127.0.0.1` and relies on Tailscale HTTPS (`tailscale serve`), rejecting non-loopback header-only setups at startup.
* **Revocable sessions & one-scan pairing:** Pairing codes are loopback-created and single-use; tokens are exchanged for TTL-bounded in-memory session cookies (`HttpOnly`, `SameSite=Strict`). Logging out immediately revokes both the session and active SSE streams.
* **Strict browser defense:** Enforces `Host` allowlists, `Origin` / `Sec-Fetch-Site` CSRF validation on all mutations, exact `application/json` media-type checks, per-peer login rate limiting, env-only socket secrets (never in `argv`), and a `realpath`-verified static file allowlist.
* **Zero stale-surface actions:** Late responses from previous tabs are dropped by `selectionGen` / `screen.rev`, controls stay locked until the active surface is confirmed live, writes serialize per surface with `stdin` `EPIPE` guards and `SIGKILL` escalation, and ambiguous timeouts return explicit `504 outcomeUnknown`.
* **VPN + Tailscale coexistence:** Built-in userspace `tailscaled` mode so Relay runs alongside Clash, Surge, or Shadowrocket without TUN conflicts—see [docs/VPN_TAILSCALE_GUIDE.md](docs/VPN_TAILSCALE_GUIDE.md).

---

## Architecture

```mermaid
flowchart LR
  Phone["iPhone PWA<br/>Safari / Home Screen"] <-- "Persistent SSE +<br/>Line Deltas (Tailscale HTTPS)" --> Bridge["Local Node Bridge<br/>127.0.0.1:4380"]
  MenuBar["Relay.app<br/>macOS Menu Bar (Swift)"] -- "Loopback Control<br/>& 1-Scan QR Pairing" --> Bridge
  Bridge -- "Direct Unix Socket<br/>JSON-RPC (env auth)" --> Cmux["cmux Local Socket<br/>Workspaces & Surfaces"]
  Bridge -- "Prevent Sleep" --> Caff["macOS caffeinate"]
```

* **Zero external runtime dependencies:** Runs directly on Node 22.18+ / 24+ native TypeScript stripping (`src/*.ts`), vanilla ES modules (`public/app.js`), and a single-file Swift/AppKit menu bar binary (`macos/CmuxRemoteMenu.swift`).
* **Offline-resilient shell:** Scoped Service Worker (`public/sw.js`) caches only the allowlisted app shell and never caches live API/SSE payloads.

---

## Configuration

<details>
<summary><strong>Manual CLI start &amp; environment variables</strong></summary>

<br />

If you prefer running the bridge directly from a terminal instead of `Relay.app`:

```bash
CMUX_SOCKET_PASSWORD="your-cmux-password" \
BRIDGE_TOKEN="$(openssl rand -hex 24)" \
npm start
```

Expose privately to your Tailnet over HTTPS:

```bash
tailscale serve --bg 4380
```

| Variable | Default | Description |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | Bind host (keep loopback when using `tailscale serve`) |
| `PORT` | `4380` | Local HTTP port |
| `CMUX_BIN` | `/Applications/cmux.app/Contents/Resources/bin/cmux` | Path to `cmux` CLI |
| `CMUX_SOCKET_PATH` | *(auto-discovered)* | Optional custom socket path |
| `CMUX_SOCKET_PASSWORD` | *(unset)* | Password for `cmux` socket `password` mode (passed via env only) |
| `BRIDGE_TOKEN` | *(required in real mode)* | Shared secret for PWA login / Bearer auth |
| `ALLOW_INSECURE_OPEN` | `0` | Set to `1` only to explicitly disable auth in real mode |
| `ALLOW_TAILSCALE_HEADER` | `1` | Trust `Tailscale-User-Login` from loopback `tailscale serve` |
| `ALLOWED_TAILSCALE_USERS` | *(unset)* | Optional comma-separated Tailscale logins (`you@example.com`) |
| `ALLOWED_HOSTS` | *(unset)* | Extra allowed `Host` headers beyond loopback and `*.ts.net` |
| `COOKIE_SECURE` | `auto` | `auto`, `true`, or `false` for `Secure` cookie attribute |
| `SCREEN_POLL_MS` | `900` | Active poll interval (ms) for the viewed surface |
| `SCREEN_IDLE_POLL_MS` | `2500` | Adaptive backoff interval (ms) when terminal output is idle |
| `STATE_POLL_MS` | `3000` | Fallback workspace state sync interval (ms) |
| `MAX_SSE_CLIENTS` | `16` | Global concurrent SSE stream cap |
| `MAX_SSE_PER_IDENTITY` | `6` | Per-user/IP concurrent SSE stream cap |
| `MOCK_MODE` | `0` | Set to `1` to run with simulated workspaces |

</details>

<details>
<summary><strong>Tests &amp; verification</strong></summary>

<br />

```bash
npm test
```

Runs the full zero-dependency Node test suite covering surface role classification, live terminal activity detection, `cmux 0.65.2` sidebar parsing, stale-status auto-clearing, revocable sessions, CSRF/Host/Origin enforcement, QR pairing, SSE backpressure limits, and caffeinate control.

</details>

---

## Documentation

* **[Astra Staff Audit & Remediation Log](docs/ASTRA_AUDIT.md)** — Full 30-finding security, concurrency, and performance audit trail.
* **[VPN + Tailscale Coexistence Guide](docs/VPN_TAILSCALE_GUIDE.md)** — Zero-conflict setup with Shadowrocket, Clash, Surge, and userspace `tailscaled`.

## License

[MIT](LICENSE)
