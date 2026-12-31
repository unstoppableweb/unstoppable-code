const DARWIN_EXECUTABLES: readonly string[] = [
  'cursor-agent',
  'node',
  'cursor-agent-sea',
  'cursor-agent-worker-sea',
  'spawn-helper',
  'cursorsandbox',
  'rg',
  'crepectl',
  'cursor-askpass',
];
const LINUX_EXECUTABLES: readonly string[] = [
  'cursor-agent',
  'node',
  'cursor-agent-sea',
  'cursor-agent-worker-sea',
  'cursorsandbox',
  'rg',
  'crepectl',
  'cursor-askpass',
];
export type CursorRuntimeTargetKey =
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'linux-arm64'
  | 'linux-x64'
  | 'win32-x64'
  | 'win32-arm64';

export interface CursorRuntimeTarget {
  readonly key: CursorRuntimeTargetKey;
  readonly os: 'darwin' | 'linux' | 'windows';
  readonly arch: 'arm64' | 'x64';
  readonly archive: 'tar.gz' | 'zip';
  readonly launch: readonly string[];
  readonly hookRuntime: string;
  readonly executables: readonly string[];
  readonly required: readonly string[];
}

const WINDOWS_LAUNCH: readonly string[] = ['node.exe', 'index.js'];

export const CURSOR_RUNTIME_TARGETS: readonly CursorRuntimeTarget[] = [
  {
    key: 'darwin-arm64',
    os: 'darwin',
    arch: 'arm64',
    archive: 'tar.gz',
    launch: ['cursor-agent'],
    hookRuntime: 'node',
    executables: DARWIN_EXECUTABLES,
    required: ['cursor-agent'],
  },
  {
    key: 'darwin-x64',
    os: 'darwin',
    arch: 'x64',
    archive: 'tar.gz',
    launch: ['cursor-agent'],
    hookRuntime: 'node',
    executables: DARWIN_EXECUTABLES,
    required: ['cursor-agent'],
  },
  {
    key: 'linux-arm64',
    os: 'linux',
    arch: 'arm64',
    archive: 'tar.gz',
    launch: ['cursor-agent'],
    hookRuntime: 'node',
    executables: LINUX_EXECUTABLES,
    required: ['cursor-agent'],
  },
  {
    key: 'linux-x64',
    os: 'linux',
    arch: 'x64',
    archive: 'tar.gz',
    launch: ['cursor-agent'],
    hookRuntime: 'node',
    executables: LINUX_EXECUTABLES,
    required: ['cursor-agent'],
  },
  {
    key: 'win32-x64',
    os: 'windows',
    arch: 'x64',
    archive: 'zip',
    launch: WINDOWS_LAUNCH,
    hookRuntime: 'node.exe',
    executables: [],
    required: WINDOWS_LAUNCH,
  },
  {
    key: 'win32-arm64',
    os: 'windows',
    arch: 'arm64',
    archive: 'zip',
    launch: WINDOWS_LAUNCH,
    hookRuntime: 'node.exe',
    executables: [],
    required: WINDOWS_LAUNCH,
  },
];

export function getCursorRuntimeTarget(
  platform: string,
  arch: string,
): CursorRuntimeTarget | undefined {
  return CURSOR_RUNTIME_TARGETS.find(
    (target) => target.key === `${platform}-${arch}`,
  );
}

export function buildCursorArtifactUrl(
  target: CursorRuntimeTarget,
  version: string,
): string {
  return `https://downloads.cursor.com/lab/${version}/${target.os}/${target.arch}/agent-cli-package.${target.archive}`;
}
