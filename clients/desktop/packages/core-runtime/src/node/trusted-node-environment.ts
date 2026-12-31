export const BLOCKED_PREFIXES = ['NODE_', 'LD_', 'DYLD_', 'BASH_FUNC_'];
export const BLOCKED_NAMES = [
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ASAR',
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'BASHOPTS',
  'GCONV_PATH',
  'GLIBC_TUNABLES',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'OPENSSL_CONF',
  'OPENSSL_MODULES',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NPM_CONFIG_NODE_OPTIONS',
];

/** Only trusted application helpers, never authorized pipeline/MCP payloads. */
export function cleanTrustedNodeEnvironment(
  source: Readonly<NodeJS.ProcessEnv>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    const upper = name.toUpperCase();
    if (
      value !== undefined &&
      !BLOCKED_NAMES.includes(upper) &&
      !BLOCKED_PREFIXES.some((prefix) => upper.startsWith(prefix))
    )
      result[name] = value;
  }
  return result;
}

function posixPattern(name: string): string {
  return name.replace(
    /[A-Z]/g,
    (letter) => `[${letter}${letter.toLowerCase()}]`,
  );
}

/*
 * The shell preamble of a launcher stub that runs a trusted application helper
 * on Node: it clears every blocked variable before Node starts. Builtins only,
 * since an external filter could itself consume loader injection. Bash's
 * readonly SHELLOPTS/BASHOPTS must be de-exported when unset refuses them.
 */
export const TRUSTED_NODE_POSIX_SCRUB = `for entry in $(set); do
  name=\${entry%%=*}
  case "$name" in ${[
    ...BLOCKED_NAMES.map(posixPattern),
    ...BLOCKED_PREFIXES.map((prefix) => `${posixPattern(prefix)}*`),
  ].join(
    '|',
  )}) unset "$name" 2>/dev/null || export -n "$name" 2>/dev/null || exit 2 ;; esac
done`;

/** The Windows batch equivalent of {@link TRUSTED_NODE_POSIX_SCRUB}. */
export const TRUSTED_NODE_WINDOWS_SCRUB = [
  ...BLOCKED_NAMES.map((name) => `set "${name}="`),
  ...BLOCKED_PREFIXES.map(
    (prefix) =>
      `for /f "tokens=1 delims==" %%V in ('set ${prefix} 2^>nul') do set "%%V="`,
  ),
].join('\r\n');

export function quoteTrustedNodePosixArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
