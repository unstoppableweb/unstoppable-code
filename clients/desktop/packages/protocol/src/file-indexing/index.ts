export interface FileIndexingPreferences {
  disabledBuiltinGlobIds: string[];
  customGlobs: FileIndexingCustomGlob[];
}

export interface FileIndexingCustomGlob {
  id: string;
  pattern: string;
  enabled: boolean;
}

export interface BuiltinIndexGlob {
  id: string;
  label: string;
  pattern: string;
}

export const BUILTIN_INDEX_GLOBS: readonly BuiltinIndexGlob[] = [
  {
    id: 'node-modules',
    label: 'Node dependencies',
    pattern: '**/node_modules/**',
  },
  {
    id: 'bower-components',
    label: 'Bower components',
    pattern: '**/bower_components/**',
  },
  {
    id: 'pnpm-store',
    label: 'pnpm store',
    pattern: '**/.pnpm-store/**',
  },
  {
    id: 'yarn-cache',
    label: 'Yarn cache',
    pattern: '**/.yarn/cache/**',
  },
  {
    id: 'yarn-unplugged',
    label: 'Yarn unplugged',
    pattern: '**/.yarn/unplugged/**',
  },
  {
    id: 'python-venv',
    label: 'Python virtualenvs',
    pattern: '**/{.venv,venv,env}/**',
  },
  {
    id: 'python-caches',
    label: 'Python caches',
    pattern: '**/{__pycache__,.pytest_cache,.mypy_cache,.ruff_cache}/**',
  },
  {
    id: 'tox',
    label: 'tox envs',
    pattern: '**/.tox/**',
  },
  {
    id: 'nox',
    label: 'nox envs',
    pattern: '**/.nox/**',
  },
  {
    id: 'ruby-vendor-bundle',
    label: 'Ruby vendor/bundle',
    pattern: '**/vendor/bundle/**',
  },
  {
    id: 'gradle',
    label: 'Gradle cache',
    pattern: '**/.gradle/**',
  },
  {
    id: 'jvm-target',
    label: 'JVM target output',
    pattern: '**/target/**',
  },
] as const;

export const BUILTIN_INDEX_GLOB_IDS: ReadonlySet<string> = new Set(
  BUILTIN_INDEX_GLOBS.map((g) => g.id),
);

export function getBuiltinIndexGlob(id: string): BuiltinIndexGlob | undefined {
  return BUILTIN_INDEX_GLOBS.find((g) => g.id === id);
}

export function createDefaultFileIndexingPreferences(): FileIndexingPreferences {
  return { disabledBuiltinGlobIds: [], customGlobs: [] };
}
