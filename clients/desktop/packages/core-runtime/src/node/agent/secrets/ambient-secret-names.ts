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

export const RESERVED_AMBIENT_SECRET_PREFIXES: readonly string[] =
  Object.freeze([
    'CLAUDE_',
    'ANTHROPIC_',
    'CODEX_',
    'OPENAI_',
    'RUST_',
    'CANOPY_',
  ]);

export function isAmbientSecretName(name: string): boolean {
  return (
    !RESERVED_AMBIENT_SECRET_NAMES.has(name) &&
    !RESERVED_AMBIENT_SECRET_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}
