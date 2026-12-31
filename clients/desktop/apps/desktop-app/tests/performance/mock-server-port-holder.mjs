import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST = '127.0.0.1';
const CLIENT_FLUSH_MS = 5_000;
const serverEntry = fileURLToPath(
  new URL('../electron/mock-server/start.mjs', import.meta.url),
);
const port = Number(new URL(process.env.CANOPY_E2E_MOCK_BASE_URL).port);
const socketDir = mkdtempSync('/tmp/canopy-mock-');

const socketPath = path.join(socketDir, 'server');
let mockServer = null;
let refusing = false;

function startMockServer() {
  let listening = false;
  mockServer = fork(serverEntry, [socketPath], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  mockServer.on('error', (error) =>
    console.error('[mock-server] process error:', error),
  );
  mockServer.once('message', () => {
    listening = true;
  });
  mockServer.once('exit', (code, signal) => {
    refusing = true;
    const reason = `[mock-server] stopped unexpectedly (${signal ?? code})`;
    if (!listening) {
      console.error(`${reason} before it was ready.`);
      stop(1);
    }
    console.error(
      `${reason}. Port ${port} stays taken and refuses requests until the harness stops this process.`,
    );
  });
}

function stop(exitCode) {
  mockServer?.removeAllListeners('exit');
  mockServer?.kill();
  rmSync(socketDir, { recursive: true, force: true });
  process.exit(exitCode);
}

const listener = createServer({ noDelay: true }, (client) => {
  if (refusing) {
    client.destroy();
    return;
  }
  const upstream = connect({ path: socketPath });
  client.pipe(upstream);
  upstream.pipe(client, { end: false });
  client.on('error', () => client.destroy());
  upstream.on('error', () => upstream.destroy());
  client.once('close', () => upstream.destroy());
  upstream.once('close', () => {
    client.destroySoon();
    setTimeout(() => client.destroy(), CLIENT_FLUSH_MS).unref();
  });
});
listener.once('error', (error) => {
  console.error(`[mock-server] could not listen on port ${port}:`, error);
  stop(1);
});
listener.listen(port, HOST, () => {
  listener.removeAllListeners('error');
  listener.on('error', (error) =>
    console.error('[mock-server] could not accept a connection:', error),
  );
  startMockServer();
});
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
