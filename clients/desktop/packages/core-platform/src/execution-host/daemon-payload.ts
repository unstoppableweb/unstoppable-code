// Imported by the build and release scripts under plain Node: no imports.

/**
 * The bundled host entries the daemon serves, staged by `build:core-daemon`
 * beside the executable in `execution-hosts/`. The agent host is not one:
 * the daemon serves it in process (CAN-9909 8a-H). The daemon runs them only
 * through its execution host shell, so every host it launches has a budget.
 * The standalone CLI release and the Linux CLI installer require every one
 * on macOS and Linux (CAN-5631, CAN-5672).
 */
/** The terminal host (CAN-5088); it loads the staged node-pty beside it. */
export const DAEMON_TERMINAL_HOST_ENTRY = 'terminal-host.js';

/** The pipeline host (CAN-5086), bundled from desktop-shared's executor. */
export const DAEMON_PIPELINE_HOST_ENTRY = 'pipeline-host.js';

export const DAEMON_EXECUTION_HOST_ENTRIES = Object.freeze([
  'code-graph-build-host.js',
  'code-graph-read-host.js',
  'code-graph-fingerprint-host.js',
  DAEMON_TERMINAL_HOST_ENTRY,
  DAEMON_PIPELINE_HOST_ENTRY,
]);

/**
 * The packages the code-graph runtime resolves from `node_modules/` beside a
 * standalone executable. The `typescript` package is a wrapper that requires
 * `@typescript/old`, so that package ships too.
 */
export const CODE_GRAPH_RUNTIME_MODULES = Object.freeze([
  'web-tree-sitter',
  'typescript',
  '@typescript/old',
]);

/**
 * The Copilot SDK and the JSON-RPC package it requires (CAN-10638), staged
 * beside every daemon as a subset (scripts/lib/staged-runtime-subset.mjs).
 * The daemon loads none of this until P9-C2 composes its runtime.
 */
export const COPILOT_SDK_RUNTIME_MODULES = Object.freeze([
  '@github/copilot-sdk',
  'vscode-jsonrpc',
]);

/**
 * Must declare `{"type":"commonjs"}`, or Node loads the SDK's CJS files as
 * ESM.
 */
export const COPILOT_SDK_CJS_MANIFEST =
  'node_modules/@github/copilot-sdk/dist/cjs/package.json';

/** The file `require('@github/copilot-sdk')` resolves to. */
export const COPILOT_SDK_ENTRY =
  'node_modules/@github/copilot-sdk/dist/cjs/index.js';

/** The file the SDK resolves `vscode-jsonrpc/node.js` to. */
export const COPILOT_SDK_JSONRPC_ENTRY = 'node_modules/vscode-jsonrpc/node.js';

/**
 * The Copilot SDK files every staged payload must hold, by one rule: each
 * staged package's `package.json` (resolution and module scope), each file
 * Node resolves across a package boundary, and each nested module-type
 * manifest. Files a package reaches by a relative `require` are not listed:
 * whole-tree subset copies keep them, and only checks with a source to
 * compare against (Linux release, smoke, dev freshness) inventory them.
 */
export const COPILOT_SDK_REQUIRED_FILES = Object.freeze([
  'node_modules/@github/copilot-sdk/package.json',
  COPILOT_SDK_ENTRY,
  COPILOT_SDK_CJS_MANIFEST,
  'node_modules/vscode-jsonrpc/package.json',
  COPILOT_SDK_JSONRPC_ENTRY,
]);

/**
 * Why a staged Copilot SDK would fail to load, or `[]` when it would not.
 * `read` returns a payload-relative file's text, or `null` when it is
 * missing or not a regular file.
 */
export function copilotSdkPayloadProblems(
  read: (relativePath: string) => string | null,
): string[] {
  const problems: string[] = [];
  for (const name of COPILOT_SDK_REQUIRED_FILES) {
    const text = read(name);
    if (text === null) problems.push(`missing ${name}`);
    else if (text.length === 0) problems.push(`empty ${name}`);
    else if (name.endsWith('/package.json')) {
      // Node refuses to resolve through a manifest it cannot parse. Fields
      // are left to Node: the smoke resolves the SDK through its `exports`.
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
    // Node strips a byte-order mark from a package.json it reads.
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? parsed
    : null;
}

/** Every package staged under `node_modules/` beside a standalone executable. */
export const STAGED_RUNTIME_MODULES = Object.freeze([
  ...CODE_GRAPH_RUNTIME_MODULES,
  ...COPILOT_SDK_RUNTIME_MODULES,
]);

/** The runtime roots beside the CLI and daemon in a release. */
export const STAGED_RUNTIME_ROOTS = Object.freeze([
  'resources/code-graph',
  ...STAGED_RUNTIME_MODULES.map((name) => `node_modules/${name}`),
]);

/**
 * The bundled pipeline definitions `build:core-daemon` stages beside the
 * daemon (CAN-5092), as path segments under the executable's directory.
 */
export const DAEMON_BUNDLED_PIPELINES_DIRECTORY = Object.freeze([
  'resources',
  'pipelines',
]);

/**
 * The bundled skills `build:core-daemon` stages beside the daemon (CAN-4483),
 * as path segments under the executable's directory: the same brand-rendered
 * tree Electron main reads as its bundled skills directory. The daemon's skill
 * list only reads it.
 */
export const DAEMON_BUNDLED_SKILLS_DIRECTORY = Object.freeze([
  'resources',
  'skills',
]);

/** Inert vault payload beside every daemon; delivery does not enable a key slot. */
export const DAEMON_SECRET_PROTECTION_FILE = 'core-secret-protection.node';
export const DAEMON_SECRET_PROTECTION_RECEIPT =
  'core-secret-protection.node.payload.json';
export const DAEMON_SECRET_PROTECTION_MEMBERS = Object.freeze([
  DAEMON_SECRET_PROTECTION_FILE,
  DAEMON_SECRET_PROTECTION_RECEIPT,
]);
