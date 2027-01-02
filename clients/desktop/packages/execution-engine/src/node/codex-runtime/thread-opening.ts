import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  CODEX_CONFINED_READ_ONLY_PROFILE,
  CODEX_CONFINED_WORKSPACE_PROFILE,
  CODEX_DELEGATION_READ_ONLY_PROFILE,
  CODEX_DELEGATION_WRITE_PROFILE,
} from './confined-sandbox';
import type { JsonValue } from './generated/serde_json/JsonValue';
import type { SandboxMode } from './generated/v2/SandboxMode';
import type { SandboxPolicy } from './generated/v2/SandboxPolicy';
import type { ThreadStartParams } from './generated/v2/ThreadStartParams';
import type { ThreadStartResponse } from './generated/v2/ThreadStartResponse';

const BUILT_IN_READ_ONLY = ':read-only';
const BUILT_IN_WORKSPACE = ':workspace';

const READ_ONLY_COUNTERPARTS: ReadonlyMap<string, string> = new Map([
  [CODEX_CONFINED_WORKSPACE_PROFILE, CODEX_CONFINED_READ_ONLY_PROFILE],
  [CODEX_DELEGATION_WRITE_PROFILE, CODEX_DELEGATION_READ_ONLY_PROFILE],
]);
const READ_ONLY_PROFILES: ReadonlySet<string> = new Set([
  BUILT_IN_READ_ONLY,
  ...READ_ONLY_COUNTERPARTS.values(),
]);

export type CodexThreadPermissions =
  | { readonly permissions: string }
  | { readonly sandboxPolicy: SandboxPolicy };

export interface CodexThreadOpening {
  readonly params: ThreadStartParams;
  readonly permissions: CodexThreadPermissions | null;
}

export class CodexThreadPermissionsError extends Error {
  declare readonly cause?: unknown;

  constructor(cause: unknown) {
    super(
      "Codex couldn't apply this chat's permissions, so nothing was sent to it. Try again.",
    );
    this.name = 'CodexThreadPermissionsError';
    this.cause = cause;
  }
}

const field = (value: unknown, name: string): unknown =>
  isRecord(value) ? value[name] : undefined;

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((each): each is string => typeof each === 'string')
    : [];

function profileIn(
  config: ThreadStartParams['config'],
  name: string,
): JsonValue | undefined {
  const nested = field(config?.permissions, name);
  return (nested as JsonValue | undefined) ?? config?.[`permissions.${name}`];
}

function grantsWrite(value: unknown): boolean {
  return (
    value === 'write' ||
    (isRecord(value) && Object.values(value).some(grantsWrite))
  );
}

function isReadOnly(
  config: ThreadStartParams['config'],
  name: string,
): boolean {
  if (READ_ONLY_PROFILES.has(name)) return true;
  const profile = profileIn(config, name);
  const parent = field(profile, 'extends');
  return (
    profile !== undefined &&
    (parent === undefined || parent === BUILT_IN_READ_ONLY) &&
    !grantsWrite(field(profile, 'filesystem'))
  );
}

function withProfile(
  params: ThreadStartParams,
  name: string,
): CodexThreadOpening {
  if (isReadOnly(params.config, name)) return { params, permissions: null };
  const counterpart = READ_ONLY_COUNTERPARTS.get(name);
  const opening =
    counterpart !== undefined &&
    profileIn(params.config, counterpart) !== undefined
      ? counterpart
      : BUILT_IN_READ_ONLY;
  return {
    params: { ...params, permissions: opening },
    permissions: { permissions: name },
  };
}

function withSandbox(
  params: ThreadStartParams,
  mode: SandboxMode,
  effective: unknown,
): CodexThreadOpening {
  if (mode === 'read-only') return { params, permissions: null };
  const opened: ThreadStartParams = { ...params, sandbox: 'read-only' };
  if (mode === 'danger-full-access')
    return {
      params: opened,
      permissions: { sandboxPolicy: { type: 'dangerFullAccess' } },
    };
  const saved = field(effective, 'sandbox_workspace_write');
  const writableRoots = strings(field(saved, 'writable_roots'));
  return {
    params: {
      ...opened,
      ...(writableRoots.length > 0 &&
        params.cwd &&
        !params.runtimeWorkspaceRoots && {
          runtimeWorkspaceRoots: [params.cwd, ...writableRoots],
        }),
    },
    permissions: {
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots,
        networkAccess: field(saved, 'network_access') === true,
        excludeTmpdirEnvVar: field(saved, 'exclude_tmpdir_env_var') === true,
        excludeSlashTmp: field(saved, 'exclude_slash_tmp') === true,
      },
    },
  };
}

const isSandboxMode = (value: unknown): value is SandboxMode =>
  value === 'read-only' ||
  value === 'workspace-write' ||
  value === 'danger-full-access';

export function codexThreadOpening(
  params: ThreadStartParams,
  effective: unknown,
): CodexThreadOpening {
  if (params.sandbox) return withSandbox(params, params.sandbox, effective);
  if (params.permissions) return withProfile(params, params.permissions);
  for (const config of [params.config, effective]) {
    const profile = field(config, 'default_permissions');
    if (typeof profile === 'string') return withProfile(params, profile);
    const mode = field(config, 'sandbox_mode');
    if (isSandboxMode(mode)) return withSandbox(params, mode, effective);
  }
  return { params, permissions: null };
}

export function withCodexThreadPermissions(
  response: ThreadStartResponse,
  params: ThreadStartParams,
  applied: CodexThreadPermissions,
): ThreadStartResponse {
  if ('sandboxPolicy' in applied)
    return {
      ...response,
      sandbox: applied.sandboxPolicy,
      activePermissionProfile: null,
    };
  const id = applied.permissions;
  const parent = field(profileIn(params.config, id), 'extends');
  const isWorkspace = [id, parent].includes(BUILT_IN_WORKSPACE);
  return {
    ...response,
    sandbox:
      id === ':danger-full-access'
        ? { type: 'dangerFullAccess' }
        : {
            type: 'workspaceWrite',
            writableRoots: [],
            networkAccess: false,
            excludeTmpdirEnvVar: !isWorkspace,
            excludeSlashTmp: !isWorkspace,
          },
    activePermissionProfile: {
      id,
      extends: typeof parent === 'string' ? parent : null,
    },
  };
}
