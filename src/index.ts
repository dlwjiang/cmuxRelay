import { RealCmuxClient } from './cmux.ts';
import { loadConfig, validateStartupConfig } from './config.ts';
import { MockCmuxClient } from './mock-cmux.ts';
import { createBridgeServer } from './server.ts';

async function main(): Promise<void> {
  const config = loadConfig();
  validateStartupConfig(config);

  const client = config.mockMode ? new MockCmuxClient() : new RealCmuxClient(config);
  const bridge = createBridgeServer(config, client);

  const { host, port } = await bridge.start();
  const health = await client.getHealth();

  console.log(`cmux-remote-pwa listening on http://${host}:${port}`);
  if (config.mockMode) {
    console.log('Mode: MOCK_MODE (simulated cmux workspaces)');
  } else if (health.cmuxReachable) {
    console.log(`Connected to ${health.version ?? 'cmux'} (${health.socketMode ?? 'socket'})`);
  } else {
    console.warn(`cmux not reachable yet [${health.errorCode ?? 'unknown'}]: ${health.error ?? 'unknown error'}`);
    if (health.hint) {
      console.warn(`Hint: ${health.hint}`);
    }
  }

  if (config.bridgeToken) {
    console.log('Auth: BRIDGE_TOKEN required (revocable HttpOnly session cookie / Bearer token).');
  } else if (config.allowInsecureOpen) {
    console.warn('Auth: ALLOW_INSECURE_OPEN=1 enabled (no bridge token required).');
  }
  if (config.allowedTailscaleUsers.length > 0) {
    console.log(`Tailscale allowlist: ${config.allowedTailscaleUsers.join(', ')}`);
  }
  console.log(`Tailscale tip: run \`tailscale serve --bg ${port}\` to expose over HTTPS on your tailnet.`);

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down...`);
    void bridge.stop().finally(() => {
      process.exit(0);
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
