import { CORE_WORKSPACE_GET_SCHEMA_REVISION } from '@canopy/protocol/canopy-core';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import type { FirstScreenRead } from '@/lib/first-screen/first-screen-payload';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';

export interface SharedJsonRead {
  readonly ok: boolean;
  readonly status: number;
  readonly body: unknown;
}

const inflight = new Map<string, Promise<SharedJsonRead>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SHARED_READ_DEADLINE_MS = 30_000;

async function readJson(path: string): Promise<SharedJsonRead> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SHARED_READ_DEADLINE_MS);
  try {
    const response = await fetchBackendUrl(path, {
      cache: 'no-store',
      signal: controller.signal,
    });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch (error) {
      if (controller.signal.aborted) throw error;
      body = null;
    }
    return { ok: response.ok, status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

function sharedRead(
  path: string,
  read: () => Promise<SharedJsonRead> = () => readJson(path),
): Promise<SharedJsonRead> {
  const pending = inflight.get(path);
  if (pending !== undefined) return pending;
  const request = read().finally(() => {
    if (inflight.get(path) === request) inflight.delete(path);
  });
  inflight.set(path, request);
  return request;
}

async function readOverWebCore(
  webCore: WebCoreConnection,
  workspaceExternalId: string,
): Promise<SharedJsonRead> {
  const reply = await webCore.invoker.request('core.workspace.get', {
    workspaceId: workspaceExternalId,
    revision: CORE_WORKSPACE_GET_SCHEMA_REVISION,
  });
  if (!reply.ok)
    return {
      ok: false,
      status: reply.error.kind === 'not_found' ? 404 : 500,
      body: { error: reply.error.message },
    };
  const settings = isRecord(reply.value)
    ? reply.value.cloudSettings
    : undefined;
  if (!isRecord(settings)) return { ok: true, status: 200, body: null };
  const { defaultPluginSelectionsUnavailable, ...workspace } = settings;
  return {
    ok: true,
    status: 200,
    body: {
      workspace,
      ...(defaultPluginSelectionsUnavailable === undefined
        ? {}
        : { defaultPluginSelectionsUnavailable }),
    },
  };
}

export function readCloudWorkspaceSettings(
  workspaceExternalId: string,
  primed?: FirstScreenRead,
  webCore: WebCoreConnection | null = null,
): Promise<SharedJsonRead> {
  if (primed !== undefined)
    return Promise.resolve({
      ok: primed.status >= 200 && primed.status < 300,
      status: primed.status,
      body: primed.body,
    });
  const path = `/cloud/workspaces/${encodeURIComponent(workspaceExternalId)}/settings`;
  return webCore !== null &&
    (webCore.schemaRevision?.('core.workspace.get') ?? 1) >=
      CORE_WORKSPACE_GET_SCHEMA_REVISION
    ? sharedRead(path, () => readOverWebCore(webCore, workspaceExternalId))
    : sharedRead(path);
}

export function readSeededBlueprint(
  apiNamespace: string,
  blueprintExternalId: string,
): Promise<SharedJsonRead> {
  return sharedRead(
    `/v1/${encodeURIComponent(apiNamespace)}/public-shares/workspaces/${encodeURIComponent(blueprintExternalId)}`,
  );
}
