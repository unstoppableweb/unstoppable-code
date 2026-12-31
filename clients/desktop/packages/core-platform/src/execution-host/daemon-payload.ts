export const DAEMON_TERMINAL_HOST_ENTRY = 'terminal-host.js';

export const DAEMON_PIPELINE_HOST_ENTRY = 'pipeline-host.js';

export const DAEMON_ARCHIVE_IO_HOST_ENTRY = 'archive-io-host.js';

export const DAEMON_ARCHIVE_IO_DATA_ROOT_ENV = 'CANOPY_ARCHIVE_IO_DATA_ROOT';

export const DAEMON_EXECUTION_HOST_ENTRIES = Object.freeze([
  'code-graph-build-host.js',
  'code-graph-read-host.js',
  'code-graph-fingerprint-host.js',
  DAEMON_TERMINAL_HOST_ENTRY,
  DAEMON_PIPELINE_HOST_ENTRY,
  DAEMON_ARCHIVE_IO_HOST_ENTRY,
]);

export const CODE_GRAPH_RUNTIME_MODULES = Object.freeze([
  'web-tree-sitter',
  'typescript',
  '@typescript/old',
]);

export const COPILOT_SDK_RUNTIME_MODULES = Object.freeze([
  '@github/copilot-sdk',
  'vscode-jsonrpc',
]);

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
  ...CODE_GRAPH_RUNTIME_MODULES,
  ...COPILOT_SDK_RUNTIME_MODULES,
]);

export const STAGED_RUNTIME_ROOTS = Object.freeze([
  'resources/code-graph',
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

export const SERVICE_DAEMON_PAYLOAD = Object.freeze({
  secretProtectionMembers: DAEMON_SECRET_PROTECTION_MEMBERS,
  executionHostEntries: DAEMON_EXECUTION_HOST_ENTRIES,
  runtimeRoots: STAGED_RUNTIME_ROOTS,
  darwinAppFiles: Object.freeze(['core-peer-identity.node']),
});
