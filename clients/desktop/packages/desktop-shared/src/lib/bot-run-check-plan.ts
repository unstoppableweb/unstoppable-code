import { createHash } from 'node:crypto';
import { z } from 'zod';
import { stableStringify } from '@canopy/protocol/plans';

export const RUN_CHECK_KINDS = Object.freeze([
  'test',
  'lint',
  'build',
  'typecheck',
  'install',
] as const);
export type RunCheckKind = (typeof RUN_CHECK_KINDS)[number];

export type RunCheckRefusal =
  | 'invalid_arguments'
  | 'not_a_package'
  | 'no_script'
  | 'no_template'
  | 'no_binary'
  | 'platform_unavailable';

const PATH_ARG = /^[A-Za-z0-9_][A-Za-z0-9_./@+-]*$/;
const DIR_SEGMENT = /^[A-Za-z0-9_@][A-Za-z0-9_.@+-]*$/;
const SCRIPT =
  /^(test|lint|build|typecheck|check|checks|format)(:[a-z0-9]+(-[a-z0-9]+)*)*$/;
const ID = z.string().min(1).max(200);

const SCRIPT_HEADS: Readonly<Record<RunCheckKind, readonly string[]>> = {
  test: ['test'],
  lint: ['lint', 'format', 'check', 'checks'],
  build: ['build'],
  typecheck: ['typecheck', 'check', 'checks'],
  install: [],
};

const hasDotDotSegment = (value: string): boolean =>
  value.split('/').some((segment) => segment === '..');

export const runCheckInputSchema = z
  .object({
    projectId: ID,
    worktreeId: ID,
    repo: ID.optional(),
    packageDir: z
      .string()
      .max(200)
      .refine((dir) => {
        if (dir === '') return true;
        const segments = dir.split('/');
        return (
          segments.length <= 8 &&
          segments.every((s) => s !== '.' && s !== '..' && DIR_SEGMENT.test(s))
        );
      })
      .optional(),
    check: z.enum(RUN_CHECK_KINDS),
    script: z.string().max(64).regex(SCRIPT).optional(),
    paths: z
      .array(
        z
          .string()
          .max(200)
          .regex(PATH_ARG)
          .refine((path) => !hasDotDotSegment(path)),
      )
      .max(20)
      .optional(),
    timeoutSeconds: z.number().int().min(30).max(1800).optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    const paths = input.paths ?? [];
    if (paths.length > 0 && input.check !== 'test' && input.check !== 'lint')
      ctx.addIssue({ code: 'custom', message: 'paths' });
    if (input.script === undefined) return;
    const head = input.script.split(':')[0] ?? '';
    if (!SCRIPT_HEADS[input.check].includes(head))
      ctx.addIssue({ code: 'custom', message: 'script' });
  });
export type RunCheckInput = z.infer<typeof runCheckInputSchema>;

export type RunCheckManager = 'pnpm' | 'npm';

const LOCKFILES: Readonly<Record<string, string>> = {
  'pnpm-lock.yaml': 'pnpm',
  'package-lock.json': 'npm',
  'npm-shrinkwrap.json': 'npm',
  'yarn.lock': 'yarn',
  'bun.lockb': 'bun',
  'bun.lock': 'bun',
};
export const RUN_CHECK_LOCKFILE_NAMES: readonly string[] = Object.freeze(
  Object.keys(LOCKFILES).sort(),
);
const LOCKFILE_NAMES = RUN_CHECK_LOCKFILE_NAMES;

const TRUSTED_FILES = Object.freeze([
  '.config/mise.toml',
  '.config/mise/config.toml',
  '.corepack.env',
  '.mise/config.toml',
  '.mise.local.toml',
  '.mise.toml',
  '.node-version',
  '.npmrc',
  '.nvmrc',
  '.pnpmfile.cjs',
  '.pnpmfile.mjs',
  '.rtx.toml',
  '.tool-versions',
  'mise.local.toml',
  'mise.toml',
  'mise/config.toml',
  'pnpm-workspace.yaml',
]);
const TRUSTED_FIELDS = Object.freeze([
  'config',
  'devEngines',
  'engines',
  'packageManager',
  'pnpm',
  'scripts',
  'volta',
]);

export type RunCheckFiles = Readonly<Record<string, string | null>>;

const join = (dir: string, name: string): string =>
  dir === '' ? name : `${dir}/${name}`;

function dirChain(packageDir: string): string[] {
  const segments = packageDir === '' ? [] : packageDir.split('/');
  return segments
    .map((_, index) => segments.slice(0, segments.length - index).join('/'))
    .concat('');
}

export function runCheckReadList(input: RunCheckInput): string[] {
  const paths = new Set(LOCKFILE_NAMES);
  for (const dir of dirChain(input.packageDir ?? '')) {
    paths.add(join(dir, 'package.json'));
    for (const name of TRUSTED_FILES) paths.add(join(dir, name));
  }
  return [...paths].sort();
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value))
      : null;
  } catch {
    return null;
  }
}

export function chooseRunCheckManager(
  files: RunCheckFiles,
): RunCheckManager | 'no_template' {
  const families = new Set(
    LOCKFILE_NAMES.filter((name) => typeof files[name] === 'string').map(
      (name) => LOCKFILES[name],
    ),
  );
  const [family] = [...families];
  if (families.size !== 1 || (family !== 'pnpm' && family !== 'npm'))
    return 'no_template';
  const rootText = files['package.json'];
  if (typeof rootText !== 'string') return family;
  const root = parseObject(rootText);
  if (root === null) return 'no_template';
  const declared = root.packageManager;
  if (declared === undefined) return family;
  if (typeof declared !== 'string') return 'no_template';
  return declared.split('@')[0] === family ? family : 'no_template';
}

export function runCheckArgv(
  manager: RunCheckManager,
  input: RunCheckInput,
): string[] {
  if (input.check === 'install')
    return manager === 'pnpm' ? ['install', '--frozen-lockfile'] : ['ci'];
  const script = input.script ?? input.check;
  const paths = input.paths ?? [];
  if (manager === 'pnpm') return ['run', script, ...paths];
  return paths.length > 0 ? ['run', script, '--', ...paths] : ['run', script];
}

type TrustVerdict = { trusted: boolean };

function compareTrustedSet(
  input: RunCheckInput,
  working: RunCheckFiles,
  base: RunCheckFiles | null,
): TrustVerdict {
  if (input.check === 'install' || base === null) return { trusted: false };
  const read = (
    files: RunCheckFiles,
    path: string,
  ): string | null | undefined =>
    Object.prototype.hasOwnProperty.call(files, path) ? files[path] : undefined;
  for (const path of runCheckReadList(input)) {
    const left = read(working, path);
    const right = read(base, path);
    if (left === undefined || right === undefined) return { trusted: false };
    if (path === 'package.json' || path.endsWith('/package.json')) {
      if (left === null || right === null) {
        if (left !== right) return { trusted: false };
        continue;
      }
      const a = parseObject(left);
      const b = parseObject(right);
      if (a === null || b === null) return { trusted: false };
      for (const field of TRUSTED_FIELDS)
        if (stableStringify(a[field]) !== stableStringify(b[field]))
          return { trusted: false };
    } else if (left !== right) return { trusted: false };
  }
  return { trusted: true };
}

const FIXED_EXCLUDED_ROOTS = Object.freeze([
  '/Users/Shared',
  '/dev/shm',
  '/private/tmp',
  '/private/var/folders',
  '/private/var/tmp',
  '/tmp',
  '/var/folders',
  '/var/tmp',
]);

const isUnder = (path: string, root: string): boolean =>
  path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);

export function runCheckPathCandidates(rawPath: string): string[] {
  return [
    ...new Set(rawPath.split(':').filter((entry) => entry.startsWith('/'))),
  ];
}

export type RunCheckPathDirFacts = {
  readonly entry: string;
  readonly realDir: string | null;
  readonly binaries: Partial<
    Record<
      RunCheckManager,
      { readonly realPath: string; readonly regularExecutable: boolean }
    >
  >;
};

export function selectRunCheckBinary(
  facts: readonly RunCheckPathDirFacts[],
  excludedRoots: readonly string[],
  manager: RunCheckManager,
): { binary: string; binaryRealPath: string; path: string } | null {
  const roots = [...FIXED_EXCLUDED_ROOTS, ...excludedRoots].filter((root) =>
    root.startsWith('/'),
  );
  const outside = (path: string): boolean =>
    path.startsWith('/') &&
    !path.includes(':') &&
    !roots.some((root) => isUnder(path, root));
  const dirs: string[] = [];
  let found: { binary: string; binaryRealPath: string } | null = null;
  for (const fact of facts) {
    const dir = fact.realDir;
    if (dir === null || !outside(dir)) continue;
    if (dirs.includes(dir)) continue;
    dirs.push(dir);
    const candidate = fact.binaries[manager];
    if (
      found === null &&
      candidate?.regularExecutable === true &&
      outside(candidate.realPath)
    )
      found = {
        binary: join(dir, manager),
        binaryRealPath: candidate.realPath,
      };
  }
  return found === null ? null : { ...found, path: dirs.join(':') };
}

const ENV_NAMES = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'TMPDIR',
  'NODE_EXTRA_CA_CERTS',
  'SSH_AUTH_SOCK',
  'PNPM_HOME',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'ASDF_DATA_DIR',
  'ASDF_DIR',
  'MISE_DATA_DIR',
  'VOLTA_HOME',
  ...['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY'].flatMap((name) => [
    name,
    name.toLowerCase(),
  ]),
  'CANOPY_DEV_SUITE_MAX_RUN_CONCURRENCY',
  'CANOPY_DEV_SUITE_MAX_E2E_CONCURRENCY',
  'CANOPY_DEV_SCRIPT_KILL_GRACE_MS',
  'CANOPY_DEV_SCRIPT_MAX_DESCENDANT_PROCESSES',
  'CANOPY_DEV_SCRIPT_MEMORY_PRESSURE_THRESHOLD_MB',
  'CANOPY_DEV_SCRIPT_WATCHDOG_COMPRESSOR_LIMIT_PERCENT',
  'CANOPY_DEV_SCRIPT_WATCHDOG_INTERVAL_MS',
  'CANOPY_DEV_SCRIPT_WATCHDOG_MEMORY_FLOOR_MB',
]);

export function runCheckEnv(
  base: Readonly<Record<string, string | undefined>>,
  path: string,
  manager: RunCheckManager,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base))
    if (value !== undefined && (ENV_NAMES.has(name) || name.startsWith('LC_')))
      env[name] = value;
  env.TERM = 'dumb';
  env.PATH = path;
  env.npm_config_script_shell = '/bin/sh';
  if (manager === 'pnpm') env.npm_config_verify_deps_before_run = 'warn';
  return env;
}

export type RunCheckPlan = {
  readonly manager: RunCheckManager;
  readonly binary: string;
  readonly binaryRealPath: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly trusted: boolean;
  readonly planDigest: string;
};

export type RunCheckPlanFacts = {
  readonly platform: string;
  readonly checkoutRealPath: string;
  readonly cwdRealPath: string;
  readonly working: RunCheckFiles;
  readonly base: RunCheckFiles | null;
  readonly pathFacts: readonly RunCheckPathDirFacts[];
  readonly excludedRoots: readonly string[];
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
};

export function buildRunCheckPlan(
  rawInput: unknown,
  facts: RunCheckPlanFacts,
): { ok: true; plan: RunCheckPlan } | { ok: false; reason: RunCheckRefusal } {
  if (facts.platform === 'win32')
    return { ok: false, reason: 'platform_unavailable' };
  const parsed = runCheckInputSchema.safeParse(rawInput);
  if (!parsed.success) return { ok: false, reason: 'invalid_arguments' };
  const input = parsed.data;
  const packageDir = input.packageDir ?? '';
  const expectedCwd =
    packageDir === ''
      ? facts.checkoutRealPath
      : `${facts.checkoutRealPath}/${packageDir}`;
  if (
    !facts.checkoutRealPath.startsWith('/') ||
    facts.cwdRealPath !== expectedCwd
  )
    return { ok: false, reason: 'not_a_package' };
  const packageText = facts.working[join(packageDir, 'package.json')];
  const pkg = typeof packageText === 'string' ? parseObject(packageText) : null;
  if (pkg === null) return { ok: false, reason: 'not_a_package' };
  if (input.check !== 'install') {
    const scripts = pkg.scripts;
    const name = input.script ?? input.check;
    if (
      scripts === null ||
      typeof scripts !== 'object' ||
      !Object.prototype.hasOwnProperty.call(scripts, name)
    )
      return { ok: false, reason: 'no_script' };
  }
  const manager = chooseRunCheckManager(facts.base ?? facts.working);
  if (manager === 'no_template') return { ok: false, reason: 'no_template' };
  const selected = selectRunCheckBinary(
    facts.pathFacts,
    [...facts.excludedRoots, facts.checkoutRealPath],
    manager,
  );
  if (selected === null) return { ok: false, reason: 'no_binary' };
  const { trusted } = compareTrustedSet(input, facts.working, facts.base);
  const argv = Object.freeze(runCheckArgv(manager, input));
  const trustedSet = runCheckReadList(input).map((path) => [
    path,
    Object.prototype.hasOwnProperty.call(facts.working, path)
      ? facts.working[path]
      : { unread: true },
  ]);
  const runs = {
    manager,
    binary: selected.binary,
    binaryRealPath: selected.binaryRealPath,
    argv,
    cwd: facts.cwdRealPath,
    env: Object.freeze(runCheckEnv(facts.baseEnv, selected.path, manager)),
    timeoutMs: (input.timeoutSeconds ?? 600) * 1000,
    trusted,
  };
  const planDigest = createHash('sha256')
    .update(stableStringify({ ...runs, trustedSet }), 'utf8')
    .digest('hex');
  return { ok: true, plan: Object.freeze({ ...runs, planDigest }) };
}
