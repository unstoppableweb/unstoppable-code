import type { PairedComputersApi } from '@canopy/desktop-shared/types';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  authorityIdOf,
  parseAuthorityQualifiedId,
} from '@canopy/protocol/authority-qualified-id';
import {
  readProjectedSidebarItemGroups,
  type SidebarItemGroup,
  type SidebarItemGroupUpdateRequest,
} from '@canopy/protocol/sidebar';
import type {
  SidebarItemGroupDrop,
  WorkspacesSidebarSectionsProps,
} from '@canopy/ui-app';
import {
  mintPairedFenceToken,
  type PairedFenceToken,
} from '@/stores/chat/paired-computer/account-generation';
import { mintFenceTokenFor } from '@/stores/chat/paired-computer/dispatch-fence';
import {
  fencedPairedInvoke,
  PairedActionDroppedError,
} from '@/stores/chat/paired-computer/fenced-paired-invoke';
import { isPairedCallTimeout } from '@/stores/chat/paired-call-timeout';
import { pairedSidebarStore } from './paired-computers-sidebar-store';
import { pairedRemoteWorkspaceId } from './usePairedComputersSidebar';

/**
 * Edits to a paired computer's sidebar from the main window (CAN-8093): its
 * groups, pins and hidden tasks, sent to that computer on its `organize`
 * channels with its own ids. Nothing here reaches this computer's stores
 * or IPC, and an edit that can't reach that computer says why. Each edit is
 * fenced from its press, as a paired chat's Send is: one whose account or
 * pairing changes meanwhile is dropped unseen, its result and failure too.
 */

export type PairedItemGroupCommands = NonNullable<
  ReturnType<
    NonNullable<WorkspacesSidebarSectionsProps['itemGroupCommandsFor']>
  >
>;

type GroupPatch = Pick<
  SidebarItemGroupUpdateRequest,
  'name' | 'color' | 'collapsed' | 'labelHidden' | 'keepWhenEmpty'
>;

/** Shows the person why an edit didn't reach that computer. */
export type ReportPairedEditRefusal = (message: string, error: unknown) => void;

/** An edit that didn't reach that computer: the sentence shown, and why. */
export class PairedEditFailure extends Error {
  constructor(
    message: string,
    readonly underlying: unknown,
  ) {
    super(message);
    this.name = 'PairedEditFailure';
  }
}

/** An edit that can't be sent, with the sentence that says why. */
class PairedEditRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PairedEditRefusal';
  }
}

interface Target {
  readonly deviceId: string;
  readonly localId: string;
}

function targetOf(id: string): Target | null {
  const parsed = parseAuthorityQualifiedId(id);
  return parsed?.authority.kind === 'paired-computer'
    ? { deviceId: parsed.authority.deviceId, localId: parsed.localId }
    : null;
}

/**
 * The computer an edit goes to, or the reason it can't: one that is
 * connecting or needs an update is shown read-only, and so is one released
 * before the capability.
 */
function editableComputer(
  deviceId: string,
  { groups = false }: { readonly groups?: boolean } = {},
): void {
  const computer = pairedSidebarStore.getState().computers.get(deviceId);
  if (computer === undefined)
    throw new PairedEditRefusal("That computer isn't connected.");
  if (computer.organize && (!groups || computer.organizeGroups)) return;
  // A computer's name often holds its owner's, and session replay records a
  // toast: the refusal says "that computer", as the row it came from shows.
  if (computer.status === 'connecting')
    throw new PairedEditRefusal(
      "That computer is connecting. Try again once it's connected.",
    );
  throw new PairedEditRefusal(
    'Update that computer to change its sidebar from here.',
  );
}

function refusalMessage(error: unknown): string {
  if (error instanceof PairedEditRefusal) return error.message;
  // It may still have been made there (CAN-8536).
  if (isPairedCallTimeout(error))
    return "That computer didn't answer in time. Its list shows whether the change was made.";
  const detail = error instanceof Error ? error.message.trim() : '';
  return detail === ''
    ? "That change didn't reach the other computer. Try again."
    : `That change didn't reach the other computer. ${detail}`;
}

function qualify(deviceId: string, localId: string): string {
  return `${authorityIdOf({ kind: 'paired-computer', deviceId })}:${localId}`;
}

/** The created group as the sidebar lists it, its ids qualified. */
function qualifiedCreated(deviceId: string, value: unknown): SidebarItemGroup {
  const [group] = readProjectedSidebarItemGroups([value]);
  if (group === undefined)
    throw new PairedEditRefusal(
      "Couldn't create this group. The other computer didn't send it back. Try again.",
    );
  return {
    ...group,
    id: qualify(deviceId, group.id),
    memberIds: group.memberIds.map((member) => qualify(deviceId, member)),
    ...(group.emptyAnchorId === undefined
      ? {}
      : { emptyAnchorId: qualify(deviceId, group.emptyAnchorId) }),
  };
}

export interface PairedOrganizeOptions {
  readonly api: PairedComputersApi;
  readonly report: ReportPairedEditRefusal;
}

/**
 * The group commands for one paired computer's groups in a sidebar
 * project. Each resolves the computer and its own project from the ids it
 * is given, refuses anything addressed elsewhere, and sends only the
 * fields the `organize` capability allows: no positions, so a move
 * appends, and whole groups never move from here.
 */
export function pairedItemGroupCommands(
  sidebarWorkspaceId: string,
  deviceId: string,
  { api, report }: PairedOrganizeOptions,
): Required<PairedItemGroupCommands> {
  const resolve = (
    target: { readonly taskId: string } | { readonly groupId: string },
    // Creating or editing a group needs `organizeGroups` (CAN-8400).
    groups = false,
  ): { readonly scope: { workspaceLocalId: string }; readonly id: string } => {
    const id = 'taskId' in target ? target.taskId : target.groupId;
    const parsed = targetOf(id);
    if (parsed === null || parsed.deviceId !== deviceId)
      throw new PairedEditRefusal(
        "That task or group isn't on this computer's list.",
      );
    editableComputer(deviceId, { groups });
    const workspaceLocalId = pairedRemoteWorkspaceId(
      sidebarWorkspaceId,
      target,
    );
    if (workspaceLocalId === undefined)
      throw new PairedEditRefusal(
        "That task or group isn't listed here anymore.",
      );
    return { scope: { workspaceLocalId }, id: parsed.localId };
  };
  // Each command mints its fence as it is called: the person's press.
  const pressed = (): PairedFenceToken => mintPairedFenceToken(deviceId);
  const send = (
    fence: PairedFenceToken,
    channel: string,
    request: object,
  ): Promise<unknown> =>
    fencedPairedInvoke(fence, api, deviceId, channel, [request]);
  const refuse = (error: unknown): void => {
    if (error instanceof PairedActionDroppedError) return;
    report(refusalMessage(error), toAppError(error));
  };
  return {
    // A dropped create rejects with `PairedActionDroppedError`, which the
    // sidebar's group error handler shows nothing for, so no editor opens.
    create: async (itemId: string): Promise<SidebarItemGroup> => {
      const fence = pressed();
      const { scope, id } = resolve({ taskId: itemId }, true);
      const created = await send(fence, 'sidebar-item-groups:create', {
        scope,
        itemId: id,
      }).catch((error: unknown) => {
        // Unanswered in time, the group may exist there: a retry could make
        // a second one, so it says so and opens no editor (CAN-8536).
        if (!isPairedCallTimeout(error)) throw error;
        report(refusalMessage(error), toAppError(error));
        throw new PairedActionDroppedError();
      });
      return qualifiedCreated(deviceId, created);
    },
    update: async (
      groupId: string,
      patch: GroupPatch,
    ): Promise<void | false> => {
      const fence = pressed();
      try {
        const { scope, id } = resolve({ groupId }, true);
        await send(fence, 'sidebar-item-groups:update', {
          scope,
          groupId: id,
          ...patch,
        });
        return undefined;
      } catch (error) {
        // Dropped after a sign-out, switch, unpair or an account check
        // that never settled: unseen. The edit may have landed on that
        // computer, so the editor closes as after a save instead of
        // showing a failure; that computer's next snapshot shows the
        // outcome (CAN-8400).
        if (error instanceof PairedActionDroppedError) return undefined;
        report(refusalMessage(error), toAppError(error));
        // Unanswered in time, it may have landed too: the editor closes.
        return isPairedCallTimeout(error) ? undefined : false;
      }
    },
    ungroup: (groupId: string): void => {
      const fence = pressed();
      void Promise.resolve()
        .then(() => {
          const { scope, id } = resolve({ groupId });
          return send(fence, 'sidebar-item-groups:ungroup', {
            scope,
            groupId: id,
          });
        })
        .catch(refuse);
    },
    moveItem: (itemId: string, drop: SidebarItemGroupDrop): void => {
      const fence = pressed();
      void Promise.resolve()
        .then(() => {
          if (drop.before !== undefined || drop.after !== undefined)
            throw new PairedEditRefusal(
              "Tasks on another computer can't be reordered from here.",
            );
          const { scope, id } = resolve({ taskId: itemId });
          const group =
            drop.groupId === null ? null : resolve({ groupId: drop.groupId });
          return send(fence, 'sidebar-item-groups:move-item', {
            scope,
            itemId: id,
            groupId: group === null ? null : group.id,
          });
        })
        .catch(refuse);
    },
    // Never offered: a paired list doesn't drag, and groups keep that
    // computer's order.
    moveGroup: (): void => {
      refuse(
        new PairedEditRefusal(
          "Groups on another computer can't be reordered from here.",
        ),
      );
    },
  };
}

/**
 * Pins, unpins, hides or shows a paired computer's task on that computer.
 * The sidebar updates once that computer's next snapshot lists it.
 */
export function setPairedWorktreeFlags(
  sidebarWorkspaceId: string,
  worktreeId: string,
  patch: { readonly pinned?: boolean; readonly hidden?: boolean },
  { api, report }: PairedOrganizeOptions,
): void {
  // Minted at the press; undefined for a task of this computer, refused below.
  const fence = mintFenceTokenFor(worktreeId);
  void Promise.resolve()
    .then(async () => {
      const target = targetOf(worktreeId);
      if (target === null)
        throw new PairedEditRefusal(
          "That task isn't on another computer's list.",
        );
      editableComputer(target.deviceId);
      const projectId = pairedRemoteWorkspaceId(sidebarWorkspaceId, {
        taskId: worktreeId,
      });
      if (projectId === undefined)
        throw new PairedEditRefusal("That task isn't listed here anymore.");
      const task = { projectId, worktreeId: target.localId };
      if (patch.pinned !== undefined)
        await fencedPairedInvoke(
          fence,
          api,
          target.deviceId,
          'worktree:set-pinned',
          [{ ...task, pinned: patch.pinned }],
        );
      if (patch.hidden !== undefined)
        await fencedPairedInvoke(
          fence,
          api,
          target.deviceId,
          'worktree:set-hidden',
          [{ ...task, hidden: patch.hidden }],
        );
    })
    .catch((error: unknown) => {
      if (error instanceof PairedActionDroppedError) return;
      report(refusalMessage(error), toAppError(error));
    });
}

/**
 * The commands a paired computer's group list gets (CAN-8400): every edit
 * where that computer serves `organizeGroups`; otherwise membership only,
 * as #11333 offers, so its list shows no New group or Edit group and
 * collapses in this window only.
 */
export function pairedListGroupCommands(
  sidebarWorkspaceId: string,
  deviceId: string,
  options: PairedOrganizeOptions,
  // Read by the caller from `organizeGroups`, so a change re-renders it.
  editsGroups: boolean,
): PairedItemGroupCommands {
  const commands = pairedItemGroupCommands(
    sidebarWorkspaceId,
    deviceId,
    options,
  );
  if (editsGroups) return commands;
  const { ungroup, moveItem, moveGroup } = commands;
  return { ungroup, moveItem, moveGroup };
}

/** Whether that computer's groups and tasks can be edited from here now. */
export function pairedComputerOrganizes(deviceId: string): boolean {
  return (
    pairedSidebarStore.getState().computers.get(deviceId)?.organize ?? false
  );
}
