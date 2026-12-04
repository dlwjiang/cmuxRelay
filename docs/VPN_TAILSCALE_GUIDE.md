# Running a VPN / Proxy + Tailscale Simultaneously (iOS & macOS)

Running a full-tunnel VPN or proxy client alongside Tailscale is notoriously finicky because both want to own the OS VPN tunnel (`NEPacketTunnelProvider` on iOS, `utun` + default route + DNS on macOS).

The good news: **your Mac only needs *inbound* Tailscale traffic** (for `tailscale serve` to terminate HTTPS and forward to `127.0.0.1:4380`), and **Shadowrocket on iOS now supports Tailscale natively inside its own tunnel**.

---

## 1. On iOS: Shadowrocket + Tailscale (Single Tunnel)

iOS strictly allows **only one** active `NEPacketTunnelProvider` VPN profile at a time—turning on the standalone Tailscale app kills Shadowrocket and vice versa.

### Recommended Setup: Built-in Tailscale inside Shadowrocket (v2.2.92+)
Shadowrocket embeds Tailscale directly inside its own packet tunnel, so your proxy rules and your `*.ts.net` tailnet run concurrently in one iOS VPN slot.

1. In [Tailscale Admin Console → Settings → Keys](https://login.tailscale.com/admin/settings/keys), generate a **Reusable Auth Key** (`tskey-auth-...`).
2. Open **Shadowrocket → Settings → Tailscale**.
3. Enable Tailscale and sign in / paste your `tskey-auth-...` Auth Key.
4. Keep **Tailscale Exit Node OFF** inside Shadowrocket (otherwise Tailscale tries to full-tunnel all internet traffic instead of letting Shadowrocket's proxy rules handle general traffic).
5. In your Shadowrocket config rules, make sure tailnet traffic goes through Tailscale / isn't hijacked by a generic proxy rule:
   ```text
   DOMAIN-SUFFIX,ts.net,DIRECT
   IP-CIDR,100.64.0.0/10,DIRECT,no-resolve
   ```
   *(If Shadowrocket exposes a dedicated `TAILSCALE` policy/outbound in your version, route `DOMAIN-SUFFIX,ts.net` and `IP-CIDR,100.64.0.0/10` to it instead of `DIRECT`.)*
6. Verify in Safari on iOS by opening `https://<your-mac>.<your-tailnet>.ts.net` while Shadowrocket is connected.

---

## 2. On macOS: VPN / Proxy + Tailscale Coexistence

You have **three clean options** on macOS depending on what VPN/proxy app you run.

### Option A (Cleanest Universal Fix): Tailscale Userspace Networking Mode
If your Mac only needs to *host* `cmux-remote-pwa` (inbound `tailscale serve`) while **any** VPN or proxy (Clash Verge/Mihomo, Surge, Shadowrocket macOS, WireGuard, Mullvad, corporate VPN) owns system routing:

Run `tailscaled` in **userspace-networking mode** (`--tun=userspace-networking`). It runs an embedded gVisor network stack inside `tailscaled` with **zero `utun` interface, zero kernel route table changes, and zero DNS overrides**—yet **`tailscale serve` inbound HTTPS → `127.0.0.1:4380` still works natively**.

```bash
# 1. Quit the macOS Tailscale menu-bar app if running
# 2. Install/use Homebrew tailscale CLI (`brew install tailscale`) or tailscaled binary
tailscaled --tun=userspace-networking --state=$HOME/.local/state/tailscale/tailscaled.state --socket=$HOME/.local/state/tailscale/tailscaled.sock &

# 3. Authenticate and expose your local cmux bridge
tailscale --socket=$HOME/.local/state/tailscale/tailscaled.sock up
tailscale --socket=$HOME/.local/state/tailscale/tailscaled.sock serve --bg 4380
```

**Why this is awesome:**
* Zero fighting with Clash TUN, Surge Enhanced Mode, Mullvad kill-switch, or Shadowrocket macOS.
* Doesn't even require `sudo` or a macOS Network Extension.
* **Trade-off:** Your Mac can't *outbound*-ping other `100.x` nodes directly without using `--socks5-server=localhost:1055`, which you don't need at all for hosting the `cmux` PWA.

---

### Option B: Keep Native Tailscale Mac App + Proxy App (Clash Verge / Mihomo / Surge)
If you want full bidirectional Tailscale on your Mac alongside a proxy app:

#### If using System Proxy mode (not TUN)
Nothing conflicts! Tailscale owns `utun` for `100.64.0.0/10`, and your proxy app only sets macOS HTTP/SOCKS proxy settings. Just add `*.ts.net` and `100.64.0.0/10` to your proxy bypass list.

#### If using Clash Verge Rev / Mihomo **TUN Mode**
Add these overrides so Mihomo stops swallowing `100.64.0.0/10` and stops returning Fake-IPs for `*.ts.net`:

```yaml
dns:
  fake-ip-filter:
    - "*.ts.net"
    - "tailscale.com"
    - "100.100.100.100"
  nameserver-policy:
    "+.ts.net": "100.100.100.100"

tun:
  route-exclude-address:
    - 100.64.0.0/10
    - fd7a:115c:a1e0::/48

rules:
  - DOMAIN-SUFFIX,ts.net,DIRECT
  - DOMAIN-SUFFIX,tailscale.com,DIRECT
  - DOMAIN-SUFFIX,tailscale.io,DIRECT
  - IP-CIDR,100.64.0.0/10,DIRECT,no-resolve
```
*(Start Tailscale first, then enable Clash/Mihomo TUN mode.)*

#### If using Surge Mac
```ini
[General]
skip-proxy = 127.0.0.1, [::1], localhost, *.local, *.ts.net, 100.64.0.0/10
always-real-ip = *.ts.net

[Rule]
DOMAIN-SUFFIX,ts.net,DIRECT
IP-CIDR,100.64.0.0/10,DIRECT,no-resolve
```

#### If using a Commercial VPN (Mullvad)
Use **Tailscale’s native Mullvad Exit Node integration** instead of running the standalone Mullvad app—both your private tailnet and Mullvad VPN exit happen inside a single Tailscale tunnel on both Mac and iOS.

---

### Option C (Zero-VPN-Conflict Escape Hatch): Cloudflare Tunnel + Cloudflare Access
If dual-VPN on either device ever annoys you:
1. Run `cloudflared tunnel` pointing to `http://127.0.0.1:4380`.
2. Gate the hostname behind **Cloudflare Access** (email OTP / GitHub / Apple login at the edge) **AND** keep `BRIDGE_TOKEN` enabled on the bridge.
3. Works through *any* VPN or proxy on both iOS and macOS with trusted HTTPS and zero TUN conflicts, at the cost of routing encrypted traffic through Cloudflare's edge instead of direct WireGuard peer-to-peer.
