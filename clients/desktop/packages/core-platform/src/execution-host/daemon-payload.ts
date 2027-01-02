import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

export const SANDBOX_EXEC_FILE = 'canopy-sandbox-exec';
export const SANDBOX_EXEC_DIGEST = 'canopy-sandbox-exec.sha256.json';

export function sandboxExecMembers(target: string): readonly string[] {
  return target === 'linux-x64' || target === 'linux-arm64'
    ? [SANDBOX_EXEC_FILE, SANDBOX_EXEC_DIGEST]
    : [];
}

type ArtifactRefusal = 'artifact_missing' | 'artifact_invalid';

function sandboxArtifactRefusal(error: unknown): ArtifactRefusal {
  return error &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === 'ENOENT'
    ? 'artifact_missing'
    : 'artifact_invalid';
}

async function sandboxExecutableDigest(executable: string): Promise<string> {
  const info = await lstat(executable);
  if (!info.isFile() || info.size === 0 || (info.mode & 0o7777) !== 0o755)
    throw new Error('Invalid executable');
  await access(executable, constants.X_OK);
  return createHash('sha256')
    .update(await readFile(executable))
    .digest('hex');
}

export async function verifyPackagedSandboxExecFresh(
  packagedBinDir: string,
  target: string,
): Promise<ArtifactRefusal | null> {
  if (!isAbsolute(packagedBinDir) || sandboxExecMembers(target).length === 0)
    return 'artifact_invalid';

  const executable = join(packagedBinDir, SANDBOX_EXEC_FILE);
  const digest = join(packagedBinDir, SANDBOX_EXEC_DIGEST);
  try {
    const recordInfo = await lstat(digest);
    if (!recordInfo.isFile() || recordInfo.size > 128)
      return 'artifact_invalid';
    const sha256 = await sandboxExecutableDigest(executable);
    return (await readFile(digest, 'utf8')) ===
      `${JSON.stringify({ sha256 })}\n`
      ? null
      : 'artifact_invalid';
  } catch (error) {
    return sandboxArtifactRefusal(error);
  }
}

export const NONO_BINARY_NAME = 'nono';
export const NONO_BINARY_DIRECTORY = 'sandbox';
export const NONO_BINARY_PATH = `${NONO_BINARY_DIRECTORY}/${NONO_BINARY_NAME}`;

export const DAEMON_TERMINAL_HOST_ENTRY = 'terminal-host.js';

export const DAEMON_PIPELINE_HOST_ENTRY = 'pipeline-host.js';

export const DAEMON_ARCHIVE_IO_HOST_ENTRY = 'archive-io-host.js';

export const DAEMON_DICTATION_HOST_ENTRY = 'dictation-host.js';

export const DAEMON_ARCHIVE_IO_DATA_ROOT_ENV = 'CANOPY_ARCHIVE_IO_DATA_ROOT';

export const DAEMON_EXECUTION_HOST_ENTRIES = Object.freeze([
  DAEMON_TERMINAL_HOST_ENTRY,
  DAEMON_PIPELINE_HOST_ENTRY,
  DAEMON_ARCHIVE_IO_HOST_ENTRY,
  DAEMON_DICTATION_HOST_ENTRY,
]);

export const COPILOT_SDK_RUNTIME_MODULES = Object.freeze([
  '@github/copilot-sdk',
  'vscode-jsonrpc',
]);

export const SPEECH_RUNTIME_MODULES = Object.freeze([
  '@moonshine-ai/moonshine-wasm',
]);

export const SPEECH_RUNTIME_ENTRY =
  '@moonshine-ai/moonshine-wasm/moonshine.mjs';

export const COPILOT_SDK_CJS_MANIFEST =
  'node_modules/@github/copilot-sdk/dist/cjs/package.json';

export const COPILOT_SDK_ENTRY =
  'node_modules/@github/copilot-sdk/dist/cjs/index.js';

export const COPILOT_SDK_JSONRPC_ENTRY = 'node_modules/vscode-jsonrpc/node.js';

export const COPILOT_SDK_REQUIRED_FILES = Object.freeze([
  'node_modules/@github/copilot-sdk/package.json',
  COPILOT_SDK_ENTRY,
  COPILOT_SDK_CJS_MANIFEST,
  'node_modules/vscode-jsonrpc/package.json',
  COPILOT_SDK_JSONRPC_ENTRY,
]);

export function copilotSdkPayloadProblems(
  read: (relativePath: string) => string | null,
): string[] {
  const problems: string[] = [];
  for (const name of COPILOT_SDK_REQUIRED_FILES) {
    const text = read(name);
    if (text === null) problems.push(`missing ${name}`);
    else if (text.length === 0) problems.push(`empty ${name}`);
    else if (name.endsWith('/package.json')) {
      const manifest = parseJsonObject(text);
      if (manifest === null) problems.push(`${name} is not a JSON object`);
      else if (
        name === COPILOT_SDK_CJS_MANIFEST &&
        Reflect.get(manifest, 'type') !== 'commonjs'
      )
        problems.push(`${name} must declare {"type":"commonjs"}`);
    }
  }
  return problems;
}

function parseJsonObject(text: string): object | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? parsed
    : null;
}

export const STAGED_RUNTIME_MODULES = Object.freeze([
  ...COPILOT_SDK_RUNTIME_MODULES,
  ...SPEECH_RUNTIME_MODULES,
]);

export function stagedRuntimeResolveId(name: string): string {
  return SPEECH_RUNTIME_MODULES.some((module) => module === name)
    ? SPEECH_RUNTIME_ENTRY
    : name;
}

export const STAGED_RUNTIME_ROOTS = Object.freeze([
  ...STAGED_RUNTIME_MODULES.map((name) => `node_modules/${name}`),
]);

export const DAEMON_BUNDLED_PIPELINES_DIRECTORY = Object.freeze([
  'resources',
  'pipelines',
]);

export const DAEMON_BUNDLED_SKILLS_DIRECTORY = Object.freeze([
  'resources',
  'skills',
]);

export const DAEMON_SECRET_PROTECTION_FILE = 'core-secret-protection.node';
export const DAEMON_SECRET_PROTECTION_RECEIPT =
  'core-secret-protection.node.payload.json';
export const DAEMON_SECRET_PROTECTION_MEMBERS = Object.freeze([
  DAEMON_SECRET_PROTECTION_FILE,
  DAEMON_SECRET_PROTECTION_RECEIPT,
]);

const baseServiceDaemonPayload = {
  secretProtectionMembers: DAEMON_SECRET_PROTECTION_MEMBERS,
  executionHostEntries: DAEMON_EXECUTION_HOST_ENTRIES,
  runtimeRoots: STAGED_RUNTIME_ROOTS,
  darwinAppFiles: Object.freeze(['core-peer-identity.node']),
};

export function serviceDaemonPayload(target: string): Readonly<
  typeof baseServiceDaemonPayload & {
    sandboxTools: readonly string[];
    sandboxMembers: readonly string[];
  }
> {
  return Object.freeze({
    ...baseServiceDaemonPayload,
    sandboxMembers: sandboxExecMembers(target),
    sandboxTools: /^(darwin|linux)-(x64|arm64)$/.test(target)
      ? Object.freeze([NONO_BINARY_PATH])
      : [],
  });
}

export const SERVICE_DAEMON_PAYLOAD = serviceDaemonPayload(
  `${process.platform}-${process.arch}`,
);
