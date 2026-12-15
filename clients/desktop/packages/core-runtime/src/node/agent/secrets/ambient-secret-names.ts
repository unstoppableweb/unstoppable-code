/*
 * The Full-access ambient secret name rules (CAN-9909 G0-1): a copy of
 * Electron main's `isAmbientSecretName` (agent-secrets/ambient-env.ts), which
 * is Val scope and stays main's. The daemon's turn-start facts read which
 * held names main would export ambiently; a parity golden in the desktop app
 * keeps this copy equal to main's. Retire it once main's rules can move here.
 */

/** Names never set ambiently: they steer the shell, the loader or the agent. */
export const RESERVED_AMBIENT_SECRET_NAMES: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'IFS',
  'ENV',
  'BASH_ENV',
  'PS4',
  'TMPDIR',
  'USER',
  'LOGNAME',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOMESHARE',
  'CLAUDE_ENV_FILE',
]);

/** Prefixes the agents' own runtimes read; never set ambiently. */
export const RESERVED_AMBIENT_SECRET_PREFIXES: readonly string[] =
  Object.freeze([
    'CLAUDE_',
    'ANTHROPIC_',
    'CODEX_',
    'OPENAI_',
    'RUST_',
    'CANOPY_',
  ]);

/** Whether a held name may become an ambient variable, as main decides. */
export function isAmbientSecretName(name: string): boolean {
  return (
    !RESERVED_AMBIENT_SECRET_NAMES.has(name) &&
    !RESERVED_AMBIENT_SECRET_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}
