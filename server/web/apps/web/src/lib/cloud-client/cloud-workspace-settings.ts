import { CORE_WORKSPACE_GET_SCHEMA_REVISION } from '@canopy/protocol/canopy-core';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import type { FirstScreenRead } from '@/lib/first-screen/first-screen-payload';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';

/**
 * One cloud workspace settings read shared by everything that asks at once.
 *
 * `/chat` mounts three readers of the same settings route for the selected
 * project as it paints: New Task's starter prompts, its default plugins, and
 * the Getting started project setup. Each sent its own request, and the two
 * that follow seed provenance each fetched the same Blueprint after it.
 *
 * Only requests still in flight are shared. A settled answer is never served
 * again, so a save in the settings dialog, another tab, or another device is
 * visible to the next read exactly as before; there is nothing to invalidate.
 */
export interface SharedJsonRead {
  readonly ok: boolean;
  readonly status: number;
  /** The parsed body, or `null` when it was not JSON. */
  readonly body: unknown;
}

const inflight = new Map<string, Promise<SharedJsonRead>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * How long one shared read may take, body included. A stalled request is
 * aborted, so it leaves the shared slot and the next read starts afresh
 * instead of joining it.
 */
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
      // A body cut off by the deadline is a failed read, not an empty one.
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

/**
 * The settings GET's body from `core.workspace.get` revision 2 (CAN-6093):
 * its `cloudSettings` is that body's `workspace` with
 * `defaultPluginSelectionsUnavailable`. A refusal answers as the route's
 * error status, with the server's text.
 */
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

/**
 * `GET /cloud/workspaces/:id/settings`, shared with concurrent readers, or
 * the server's first-screen read of it when the caller has one. With a web
 * core connection that advertises `core.workspace.get` revision 2
 * (CAN-6093), the same body from its `cloudSettings`.
 */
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

/** The public Blueprint a project was seeded from, shared likewise. */
export function readSeededBlueprint(
  apiNamespace: string,
  blueprintExternalId: string,
): Promise<SharedJsonRead> {
  return sharedRead(
    `/v1/${encodeURIComponent(apiNamespace)}/public-shares/workspaces/${encodeURIComponent(blueprintExternalId)}`,
  );
}
