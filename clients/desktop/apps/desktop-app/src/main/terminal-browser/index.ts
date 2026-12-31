import { randomUUID } from 'node:crypto';
import { realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import { createPlatformEndpointServices } from '@canopy/core-platform';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDesktopNodeRuntime } from '../lib/node-runtime';
import {
  setTerminalBrowserShim,
  TERMINAL_BROWSER_TOKEN_ENV_VAR,
} from './environment';
import {
  bindEndpoint,
  ensureOwnerOnlyDirectory,
  hasSafeAncestors,
} from './endpoint';
import { routeTerminalBrowserRequest } from './routing';
import {
  serveTerminalBrowserRequests,
  type TerminalBrowserServer,
} from './server';
import {
  buildTerminalBrowserShim,
  isBrowserCommandPathSafe,
  type TerminalBrowserHostOpener,
} from './shim-script';
import { createTerminalBrowserTokens } from './token';

const SHIM_BASE_NAME = `${BRAND.internalName}-browser`;

let server: TerminalBrowserServer | null = null;

function warn(message: string, error?: unknown): void {
  logMainProcessWarn(`[terminal-browser] ${message}`, error);
}

async function replaceFile(
  directory: string,
  name: string,
  contents: string,
  mode: number,
): Promise<void> {
  const temporary = join(directory, `.${name}.${randomUUID()}`);
  try {
    await writeFile(temporary, contents, { mode, flag: 'wx' });
    await rename(temporary, join(directory, name));
  } finally {
    await rm(temporary, { force: true });
  }
}

async function writeShim(input: {
  shimDirectory: string;
  runtimeDirectory: string;
  socketFileName: string;
  hostOpener: TerminalBrowserHostOpener;
}): Promise<string | null> {
  const scriptPath = join(input.shimDirectory, `${SHIM_BASE_NAME}.js`);
  if (!isBrowserCommandPathSafe(scriptPath)) {
    warn('data folder path is not safe for BROWSER; no shim');
    return null;
  }
  if (
    !(await ensureOwnerOnlyDirectory(input.shimDirectory)) ||
    !(await hasSafeAncestors(input.shimDirectory))
  ) {
    warn('shim folder could be replaced by another user; no shim');
    return null;
  }
  const { nodeProcess } = await getDesktopNodeRuntime();
  const files = buildTerminalBrowserShim({
    baseName: SHIM_BASE_NAME,
    nodeExecutablePath: nodeProcess.command,
    runtimeDirectory: input.runtimeDirectory,
    socketFileName: input.socketFileName,
    tokenEnvVar: TERMINAL_BROWSER_TOKEN_ENV_VAR,
    appName: BRAND.displayName,
    hostOpener: input.hostOpener,
  });
  await replaceFile(
    input.shimDirectory,
    'package.json',
    files.packageJson,
    0o600,
  );
  await replaceFile(
    input.shimDirectory,
    `${SHIM_BASE_NAME}.sh`,
    files.launcher,
    0o700,
  );
  await replaceFile(
    input.shimDirectory,
    `${SHIM_BASE_NAME}.js`,
    files.script,
    0o700,
  );
  return scriptPath;
}

export async function startTerminalBrowserRouting(): Promise<void> {
  const os = hostOperatingSystem();
  if (os !== 'darwin' && os !== 'linux') return;
  try {
    const dataRoot = await realpath(getCanopyDataDir());
    const endpoints = createPlatformEndpointServices(os);
    if (endpoints.semantics !== 'filesystem-socket') return;
    const address = endpoints.address({
      dataRoot,
      endpointName: SHIM_BASE_NAME,
    });
    const runtimeDirectory =
      address.alias?.runtimeDirectory ?? dirname(address.path);
    if (!(await ensureOwnerOnlyDirectory(runtimeDirectory))) {
      warn('runtime folder is not private; no shim');
      return;
    }
    const listener = await bindEndpoint(endpoints, address, warn);
    if (listener === null) return;
    const scriptPath = await writeShim({
      shimDirectory: join(dataRoot, 'terminal-browser'),
      runtimeDirectory: await realpath(runtimeDirectory),
      socketFileName: basename(address.path),
      hostOpener: os === 'darwin' ? 'open' : 'xdg-open',
    }).catch((error: unknown) => {
      warn('could not write the shim', error);
      return null;
    });
    if (scriptPath === null) {
      await listener.close();
      return;
    }
    const tokens = createTerminalBrowserTokens();
    server = serveTerminalBrowserRequests(listener, {
      tokens,
      route: routeTerminalBrowserRequest,
    });
    setTerminalBrowserShim({ path: scriptPath, tokens });
  } catch (error) {
    warn('could not start', error);
  }
}

export async function stopTerminalBrowserRouting(): Promise<void> {
  setTerminalBrowserShim(null);
  const running = server;
  server = null;
  await running?.close();
}

export { terminalBrowserShellEnvironment } from './environment';
