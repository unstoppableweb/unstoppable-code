import type { ServiceOs } from './backend';

export interface ServiceDaemonPayload {
  readonly secretProtectionMembers: readonly string[];
  readonly executionHostEntries: readonly string[];
  readonly runtimeRoots: readonly string[];
  readonly darwinAppFiles: readonly string[];
  readonly sandboxTools?: readonly string[];
  readonly sandboxMembers?: readonly string[];
}

export interface ServiceMember {
  readonly name: string;
  readonly from: 'cli' | 'bin' | 'app';
  readonly at?: string;
  readonly role:
    | 'agent'
    | 'cli'
    | 'daemon'
    | 'tool'
    | 'runtime'
    | 'notices'
    | 'app';
  readonly kind: 'program' | 'file' | 'folder';
  readonly contents?: readonly string[];
  readonly optional?: true;
}

export interface ServiceMemberNames {
  readonly os: ServiceOs;
  readonly cliName: string;
  readonly daemonName: string;
  readonly payload: ServiceDaemonPayload;
}

const TOOLS = ['claude', 'codex', 'codex-code-mode-host', 'gh', 'rg', 'rtk'];
const CODEX_WINDOWS_SANDBOX_TOOLS = [
  'codex-windows-sandbox-setup',
  'codex-command-runner',
];

export function serviceProgramName(os: ServiceOs, name: string): string {
  return os === 'win32' ? `${name}.exe` : name;
}

function nodePtyContents(os: ServiceOs): readonly string[] {
  const native = {
    darwin: ['pty.node', 'spawn-helper'],
    linux: ['pty.node'],
    win32: ['conpty.node', 'conpty_console_list.node'],
  }[os];
  return [
    'package.json',
    'lib/index.js',
    ...native.map((name) => `build/Release/${name}`),
  ];
}

const LINUX_AGENT_MEMBERS: readonly ServiceMember[] = [
  {
    name: 'resources/actions',
    from: 'cli',
    role: 'agent',
    kind: 'folder',
    contents: ['agent-prompt/action.yml', 'agent-prompt/index.js'],
  },
  {
    name: 'resources/pipelines',
    from: 'cli',
    role: 'agent',
    kind: 'folder',
    contents: ['index.json'],
  },
  { name: 'resources/skills', from: 'cli', role: 'agent', kind: 'folder' },
  {
    name: 'node-runtime',
    from: 'cli',
    role: 'agent',
    kind: 'folder',
    contents: ['node', 'node-runtime.json', 'NODE-LICENSE'],
  },
];

export function serviceReleaseMembers({
  os,
  cliName,
  daemonName,
  payload,
}: ServiceMemberNames): readonly ServiceMember[] {
  const daemon = serviceProgramName(os, daemonName);
  const daemonFile = (name: string): ServiceMember => ({
    name,
    from: 'bin',
    role: 'daemon',
    kind: 'file',
  });
  return [
    {
      name: serviceProgramName(os, cliName),
      from: 'cli',
      role: 'cli',
      kind: 'program',
    },
    ...(os === 'win32'
      ? [
          {
            name: 'canopy-process-identity.exe',
            from: 'cli',
            role: 'cli',
            kind: 'file',
          } as const,
        ]
      : []),
    { name: 'core-owned-child.node', from: 'cli', role: 'cli', kind: 'file' },
    ...payload.runtimeRoots.map((name): ServiceMember => ({
      name,
      from: 'cli',
      role: 'runtime',
      kind: 'folder',
    })),
    ...TOOLS.map((name) => serviceProgramName(os, name))
      .concat(payload.sandboxTools ?? [])
      .map((name): ServiceMember => ({
        name,
        from: 'bin',
        role: 'tool',
        kind: 'program',
      })),
    { name: daemon, from: 'bin', role: 'daemon', kind: 'program' },
    daemonFile(`${daemon}.identity.json`),
    daemonFile('w5-commit-log-worker.js'),
    {
      name: 'node-pty',
      from: 'bin',
      role: 'daemon',
      kind: 'folder',
      contents: nodePtyContents(os),
    },
    ...payload.secretProtectionMembers.map(daemonFile),
    ...(payload.sandboxMembers ?? []).map((name): ServiceMember => ({
      ...daemonFile(name),
      kind: name.endsWith('.json') ? 'file' : 'program',
    })),
    ...payload.executionHostEntries.map((entry) =>
      daemonFile(`execution-hosts/${entry}`),
    ),
    ...(os === 'win32' ? [daemonFile('windows-pipe-security.node')] : []),
    ...(os === 'linux' ? LINUX_AGENT_MEMBERS : []),
    {
      name: 'THIRD_PARTY_NOTICES.txt',
      from: 'app',
      role: 'notices',
      kind: 'file',
    },
  ];
}

export function serviceAppOnlyMembers({
  os,
  payload,
}: Pick<ServiceMemberNames, 'os' | 'payload'>): readonly ServiceMember[] {
  if (os === 'linux') return [];
  return [
    ...(os === 'darwin'
      ? payload.darwinAppFiles.map((name): ServiceMember => ({
          name,
          from: 'bin',
          role: 'app',
          kind: 'file',
        }))
      : CODEX_WINDOWS_SANDBOX_TOOLS.map((name): ServiceMember => ({
          name: serviceProgramName(os, name),
          from: 'bin',
          role: 'app',
          kind: 'program',
        }))),
    { name: 'resources/pipelines', from: 'bin', role: 'app', kind: 'folder' },
    { name: 'resources/skills', from: 'bin', role: 'app', kind: 'folder' },
    {
      name: 'resources/plugins',
      from: 'app',
      at: 'plugins',
      role: 'app',
      kind: 'folder',
      optional: true,
    },
  ];
}

export function serviceAppMembers(
  names: ServiceMemberNames,
): readonly ServiceMember[] {
  return [...serviceReleaseMembers(names), ...serviceAppOnlyMembers(names)];
}

export function serviceAppMemberPath(member: ServiceMember): string {
  const path = member.at ?? member.name;
  return member.from === 'app' ? path : `${member.from}/${path}`;
}
