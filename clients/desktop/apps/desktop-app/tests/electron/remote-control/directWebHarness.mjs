import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { closeCanopy, launchCanopy } from '../launchCanopy.mjs';
import { CanopyAppDriver } from '../canopyApp.mjs';
import { seedDemoWorkspaces } from '../demoWorkspaces.mjs';
import {
  REMOTE_CONTROL_WEB_ORIGIN,
  REMOTE_CONTROL_WEB_ORIGIN_LOOPBACK,
} from './harness/config.mjs';
import { withRemoteControlDbClient } from './harness/db.mjs';
import { resolveRemoteControlWebBrandId } from './harness/web-server.mjs';

export function directWebServerOptions({ relay, env = {}, ...options }) {
  return {
    ...options,
    env: {
      DEVICE_RELAY_URL: relay.url,
      DEVICE_RELAY_TOKEN_SECRET: relay.secret,
      CANOPY_WEB_MCP_CANONICAL_ORIGINS: `${resolveRemoteControlWebBrandId({ env })}=${REMOTE_CONTROL_WEB_ORIGIN}`,
      ...env,
    },
  };
}

export function sessionCookieHeader(seeded) {
  return `${seeded.cookie.name}=${seeded.cookie.value}`;
}

export function sameOriginJsonHeaders(seeded) {
  return {
    Cookie: sessionCookieHeader(seeded),
    'Content-Type': 'application/json',
    Origin: REMOTE_CONTROL_WEB_ORIGIN,
    'Sec-Fetch-Site': 'same-origin',
  };
}

export async function readRemoteControlState(window) {
  return window.evaluate(() => window.api.remoteControl.getState());
}

export async function waitForRemoteControlState(
  window,
  predicate,
  { timeoutMs = 30_000, label = 'Remote Control state' } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await readRemoteControlState(window);
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(
    `${label} not reached within ${String(timeoutMs)}ms; last=${JSON.stringify(last)}`,
  );
}

export async function launchRemoteControlDesktop({
  relay,
  seeded,
  env = {},
  desktopPreferences = {},
  seedBeforeLaunch,
}) {
  let userDataDir = null;
  let running = null;
  let closed = false;
  const removeData = () => {
    if (userDataDir) rmSync(userDataDir, { recursive: true, force: true });
  };
  try {
    userDataDir = mkdtempSync(path.join(os.tmpdir(), 'canopy-rc-e2e-'));
    mkdirSync(userDataDir, { recursive: true });
    writeFileSync(
      path.join(userDataDir, 'preferences.json'),
      JSON.stringify({
        version: 1,
        preferences: {
          onboardingCompleted: ['v1'],
          mcpProxyPort: 41000 + (Date.now() % 20000),
          ...desktopPreferences,
        },
      }),
      'utf8',
    );
    const demo = seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    await seedBeforeLaunch?.({ userDataDir, demo });

    running = await startSignedInDesktop({ relay, seeded, env, userDataDir });
    const handle = {
      ...running,
      userDataDir,
      demo,
      async quit() {
        if (!running) return;
        const stopping = running;
        running = null;
        await closeCanopy(stopping.electronApp, userDataDir, {
          keepUserData: true,
        });
      },
      async relaunch({ env: relaunchEnv = {} } = {}) {
        if (running) await handle.quit();
        running = await startSignedInDesktop({
          relay,
          seeded,
          env: { ...env, ...relaunchEnv },
          userDataDir,
        });
        if (running.deviceId !== handle.deviceId) {
          throw new Error(
            `The relaunched desktop joined as ${running.deviceId}, not ${handle.deviceId}.`,
          );
        }
        Object.assign(handle, running);
        return handle;
      },
      async teardown() {
        if (closed) return;
        closed = true;
        const stopping = running;
        running = null;
        if (stopping) {
          await closeCanopy(stopping.electronApp, userDataDir).catch(
            () => undefined,
          );
        }
        removeData();
      },
    };
    return handle;
  } catch (error) {
    if (running) {
      await closeCanopy(running.electronApp, userDataDir).catch(
        () => undefined,
      );
    }
    removeData();
    throw error;
  }
}

async function startSignedInDesktop({ relay, seeded, env, userDataDir }) {
  const launch = await launchCanopy({
    userDataDir,
    env: {
      CANOPY_E2E_CLOUD_BASE_URL: REMOTE_CONTROL_WEB_ORIGIN_LOOPBACK,
      ...env,
    },
  });
  const { electronApp } = launch;
  try {
    if (process.env.CANOPY_PORTAL_E2E_DEBUG_STDIO === '1') {
      electronApp.process().stdout?.on('data', (chunk) => {
        process.stdout.write(`[desktop-stdout] ${chunk}`);
      });
      electronApp.process().stderr?.on('data', (chunk) => {
        process.stdout.write(`[desktop-stderr] ${chunk}`);
      });
    }
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell();
    await window
      .getByTestId('worktree-row')
      .first()
      .waitFor({ state: 'visible', timeout: 30_000 });

    const supersededApiKeySave =
      /changed while the API key was being validated/;
    let saved = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      saved = await window.evaluate(
        (apiKey) => window.api.saveCanopyCloudApiKey({ apiKey }),
        seeded.apiKey,
      );
      if (saved?.status?.authenticated) break;
      const error = saved?.status?.error;
      if (
        attempt === 3 ||
        typeof error !== 'string' ||
        !supersededApiKeySave.test(error)
      ) {
        break;
      }
      await delay(attempt * 250);
    }
    if (!saved?.status?.authenticated) {
      throw new Error(`saveCanopyCloudApiKey failed: ${JSON.stringify(saved)}`);
    }
    await window.evaluate(() => {
      window.dispatchEvent(new Event('canopy:cloud-account-changed'));
    });
    await window.evaluate(() =>
      window.api.remoteControl.setAllowIncoming(true),
    );
    const state = await waitForRemoteControlState(
      window,
      (current) =>
        current.relayStatus === 'connected' && current.thisDevice !== null,
      { timeoutMs: 45_000, label: 'desktop relay connection' },
    );
    const deviceId = state.thisDevice.deviceId;
    await relay.waitFor((ids) => ids.has(deviceId), {
      label: 'the desktop on the relay',
    });
    return { electronApp, window, app, deviceId };
  } catch (error) {
    await closeCanopy(electronApp, userDataDir, { keepUserData: true }).catch(
      () => undefined,
    );
    throw error;
  }
}

async function* readServerSentEvents(body) {
  const decoder = new TextDecoder();
  let buffered = '';
  for await (const chunk of body) {
    buffered += decoder.decode(chunk, { stream: true });
    let boundary = buffered.indexOf('\n\n');
    while (boundary >= 0) {
      const block = buffered.slice(0, boundary);
      buffered = buffered.slice(boundary + 2);
      boundary = buffered.indexOf('\n\n');
      let event = 'message';
      const data = [];
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      }
      if (data.length === 0) continue;
      yield { event, data: JSON.parse(data.join('\n')) };
    }
  }
}

export async function startHostedPairing(seeded, deviceId) {
  const abort = new AbortController();
  const response = await fetch(
    `${REMOTE_CONTROL_WEB_ORIGIN_LOOPBACK}/api/v1/mcp/remotes/pair`,
    {
      method: 'POST',
      headers: sameOriginJsonHeaders(seeded),
      body: JSON.stringify({ deviceId }),
      signal: abort.signal,
    },
  );
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.startsWith('text/event-stream')) {
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { ok: false, status: response.status, body };
  }
  const events = readServerSentEvents(response.body);
  return {
    ok: true,
    status: response.status,
    async next(timeoutMs = 60_000) {
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Timed out waiting for a pairing event.')),
          timeoutMs,
        );
      });
      try {
        const result = await Promise.race([events.next(), timeout]);
        return result.done ? null : result.value;
      } finally {
        clearTimeout(timer);
      }
    },
    abort: () => abort.abort(),
  };
}

export async function answerDesktopPairingPrompt(window, { code, approve }) {
  const prompt = window.getByTestId('remote-access-incoming-pairing-body');
  await prompt.waitFor({ state: 'visible', timeout: 30_000 });
  const shownCode = (
    await window.getByTestId('remote-access-incoming-pairing-code').innerText()
  ).replace(/\D/g, '');
  if (shownCode !== code.replace(/\D/g, '')) {
    throw new Error(
      `Desktop shows pairing code ${shownCode}, the web shows ${code}.`,
    );
  }
  await window
    .getByTestId(
      approve
        ? 'remote-access-incoming-pairing-allow'
        : 'remote-access-incoming-pairing-decline',
    )
    .click();
}

export async function pairHostedAgents({ seeded, desktop, approve = true }) {
  const pairing = await startHostedPairing(seeded, desktop.deviceId);
  if (!pairing.ok) {
    throw new Error(
      `Hosted pairing refused: ${String(pairing.status)} ${JSON.stringify(pairing.body)}`,
    );
  }
  const first = await pairing.next();
  if (first?.event !== 'code') {
    throw new Error(`Expected a pairing code, got ${JSON.stringify(first)}`);
  }
  await answerDesktopPairingPrompt(desktop.window, {
    code: first.data.code,
    approve,
  });
  const result = await pairing.next();
  return { code: first.data.code, result };
}

export async function listHostedComputers(seeded) {
  const response = await fetch(
    `${REMOTE_CONTROL_WEB_ORIGIN_LOOPBACK}/api/v1/external-agents/computers`,
    { headers: { Cookie: sessionCookieHeader(seeded) } },
  );
  return { status: response.status, body: await response.json() };
}

export async function readHostedLeases(userId) {
  return withRemoteControlDbClient(async (client) => {
    const result = await client.query(
      `SELECT slot, purpose, relay_device_id, expires_at,
              expires_at > clock_timestamp() AS live
         FROM hosted_remote_session_leases WHERE user_id = $1 ORDER BY slot`,
      [userId],
    );
    return result.rows;
  });
}

export async function readHostedLinks(userId) {
  return withRemoteControlDbClient(async (client) => {
    const result = await client.query(
      `SELECT external_id, stable_device_identity, relay_device_id,
              hosted_paired_at, hosted_removal_requested_at, host_code,
              hosted_host_public_key
         FROM agent_remote_identities WHERE user_id = $1 ORDER BY id`,
      [userId],
    );
    return result.rows;
  });
}
