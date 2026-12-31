import type { ProjectStartPage } from '@canopy/protocol/start-page';
import { MCP_SERVER_CHANNELS } from '@canopy/desktop-shared/constants/mcp-server-channels';
import type { RemoteSurface } from '@canopy/desktop-shared/remote-control/surfaces';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { RemoteControllerRefusedError } from '../remote-protocol';
import {
  controllerCredentialParts,
  mergeControllerUrl,
} from './controller-remote-urls';

export interface StoredStartPageFields {
  readonly local?: ProjectStartPage | null;
  readonly cowork?: ProjectStartPage;
  readonly worktreeManifest?: ProjectStartPage;
  readonly sourceManifest?: ProjectStartPage;
}

export type StoredStartPages = (
  projectId: string,
  worktreeId: string | undefined,
) => Promise<StoredStartPageFields>;

type StartPageField = 'local' | 'cowork' | 'manifest';

export const CONTROLLER_START_PAGE_UNREADABLE =
  "This computer couldn't check the saved start page, so nothing was changed.";

export const CONTROLLER_URL_WRITEBACK_FIELDS: Readonly<
  Record<string, readonly string[]>
> = {
  [IPC_CHANNELS.projectsSave]: ['url'],
  [IPC_CHANNELS.workspaceSetStartPage]: ['url'],
  [IPC_CHANNELS.chatProjectUpdate]: ['url'],
  [IPC_CHANNELS.workspaceApplySourceChanges]: ['url'],
  [IPC_CHANNELS.projectApplySourceChanges]: ['url'],
  [MCP_SERVER_CHANNELS.SAVE_SERVER]: ['authorizationUrl', 'tokenUrl', 'url'],
};

interface StartPageOwner {
  readonly projectId: string;
  readonly worktreeId?: string;
  readonly field: StartPageField;
  readonly sidebarItem?: true;
}

type UrlRewrite = (url: string, owner: StartPageOwner) => Promise<string>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function startPageUrl(value: unknown): string | undefined {
  return isRecord(value) &&
    value.kind === 'url' &&
    typeof value.url === 'string'
    ? value.url
    : undefined;
}

async function withStartPageUrl(
  record: Record<string, unknown>,
  owner: StartPageOwner,
  rewrite: UrlRewrite,
): Promise<Record<string, unknown>> {
  const url = startPageUrl(record.startPage);
  if (url === undefined || !isRecord(record.startPage)) return record;
  const merged = await rewrite(url, owner);
  return merged === url
    ? record
    : { ...record, startPage: { ...record.startPage, url: merged } };
}

function requestStartPage(
  idField: string,
  field: StartPageField,
): (args: readonly unknown[], rewrite: UrlRewrite) => Promise<unknown[]> {
  return async ([request, ...rest], rewrite) => {
    if (!isRecord(request) || typeof request[idField] !== 'string')
      return [request, ...rest];
    const target = request.target;
    const worktreeId =
      isRecord(target) &&
      target.mode === 'existing' &&
      typeof target.worktreeId === 'string'
        ? target.worktreeId
        : undefined;
    return [
      await withStartPageUrl(
        request,
        { projectId: request[idField], worktreeId, field },
        rewrite,
      ),
      ...rest,
    ];
  };
}

function isSavedStartPageItem(
  item: unknown,
): item is Record<string, unknown> & { id: string } {
  return (
    isRecord(item) && typeof item.id === 'string' && item.type !== 'cowork'
  );
}

const START_PAGE_WRITES: Readonly<
  Record<
    string,
    (args: readonly unknown[], rewrite: UrlRewrite) => Promise<unknown[]>
  >
> = {
  [IPC_CHANNELS.projectsSave]: async ([items, ...rest], rewrite) => [
    Array.isArray(items)
      ? await Promise.all(
          items.map((item: unknown) =>
            isSavedStartPageItem(item)
              ? withStartPageUrl(
                  item,
                  { projectId: item.id, field: 'local', sidebarItem: true },
                  rewrite,
                )
              : item,
          ),
        )
      : items,
    ...rest,
  ],
  [IPC_CHANNELS.workspaceSetStartPage]: requestStartPage(
    'workspaceId',
    'local',
  ),
  [IPC_CHANNELS.chatProjectUpdate]: requestStartPage('projectId', 'cowork'),
  [IPC_CHANNELS.workspaceApplySourceChanges]: requestStartPage(
    'workspaceId',
    'manifest',
  ),
  [IPC_CHANNELS.projectApplySourceChanges]: requestStartPage(
    'projectId',
    'manifest',
  ),
};

function replacedStartPage(
  fields: StoredStartPageFields,
  owner: StartPageOwner,
): ProjectStartPage | null | undefined {
  if (owner.field === 'local') return fields.local;
  if (owner.field === 'cowork') return fields.cowork;
  return owner.worktreeId === undefined
    ? fields.sourceManifest
    : fields.worktreeManifest;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

function preservedWorkspaceIds(result: unknown): Set<string> {
  if (!isRecord(result)) return new Set();
  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  return new Set([
    ...stringList(result.preservedWorkspaceIds),
    ...stringList(
      warnings.map((warning: unknown) =>
        isRecord(warning) ? warning.workspaceId : undefined,
      ),
    ),
  ]);
}

function deliveredStartPages(items: unknown): Map<string, string> {
  const delivered = new Map<string, string>();
  if (!Array.isArray(items)) return delivered;
  for (const item of items) {
    if (!isSavedStartPageItem(item)) continue;
    const url = startPageUrl(item.startPage);
    if (url !== undefined) delivered.set(item.id, url);
  }
  return delivered;
}

export class ControllerUrlWritebacks {
  private readonly delivered = new Map<RemoteSurface, Map<string, string>>();
  private readonly loads = new Map<RemoteSurface, number>();

  constructor(private readonly stored: StoredStartPages | undefined) {}

  async merge(
    surface: RemoteSurface,
    channel: string,
    args: readonly unknown[],
  ): Promise<readonly unknown[]> {
    const write = START_PAGE_WRITES[channel];
    if (!write) return args;
    return write(args, async (url, owner) => {
      if (controllerCredentialParts(url).length > 0) return url;
      const read = this.stored;
      if (!read)
        throw new RemoteControllerRefusedError(
          CONTROLLER_START_PAGE_UNREADABLE,
        );
      const delivered = owner.sidebarItem
        ? this.delivered.get(surface)?.get(owner.projectId)
        : undefined;
      const stored = startPageUrl(
        replacedStartPage(await read(owner.projectId, owner.worktreeId), owner),
      );
      const merged = mergeControllerUrl(url, [
        ...(delivered === undefined ? [] : [delivered]),
        ...(stored === undefined ? [] : [stored]),
      ]);
      return merged.kind === 'carry' ? merged.value : url;
    });
  }

  begin(surface: RemoteSurface, channel: string): number | undefined {
    if (channel !== IPC_CHANNELS.projectsLoad) return undefined;
    const load = (this.loads.get(surface) ?? 0) + 1;
    this.loads.set(surface, load);
    return load;
  }

  record(
    surface: RemoteSurface,
    channel: string,
    args: readonly unknown[],
    result: unknown,
    load?: number,
  ): void {
    if (channel === IPC_CHANNELS.projectsLoad) {
      if (load !== this.loads.get(surface)) return;
      if (isRecord(result) && Array.isArray(result.items))
        this.delivered.set(surface, deliveredStartPages(result.items));
      return;
    }
    if (channel !== IPC_CHANNELS.projectsSave) return;
    const previous = this.delivered.get(surface);
    const preserved = preservedWorkspaceIds(result);
    const next = deliveredStartPages(
      Array.isArray(args[0])
        ? args[0].filter(
            (item: unknown) =>
              !isSavedStartPageItem(item) || !preserved.has(item.id),
          )
        : [],
    );
    for (const id of preserved) {
      const kept = previous?.get(id);
      if (kept !== undefined) next.set(id, kept);
    }
    this.delivered.set(surface, next);
  }

  clear(): void {
    this.delivered.clear();
    this.loads.clear();
  }
}
