import { join, relative } from 'node:path';
import {
  addSecretToGroups,
  agentSecretsDirUnder,
  ambientSecretDenyRulesFor,
  isInsideFolder,
  namesOfSecretFile,
  readChatSecretPresence,
  secretFileReadRedirectFor,
  type ChatSecretPresenceScope,
  type ChatSecretValueSource,
} from '@canopy/core-runtime/node/agent/secrets';
import type { AgentSecretGuardSnapshot } from '@canopy/protocol/canopy-core';

interface Known {
  readonly epoch: string;
  readonly revision: number;
  readonly readable: boolean;
  readonly values: AgentSecretGuardSnapshot['values'];
  readonly blocked: AgentSecretGuardSnapshot['blocked'];
  readonly files: ReadonlySet<string>;
}

interface CommandRequest {
  readonly chat: ChatSecretPresenceScope;
  readonly cwd: string;
  readonly launchId: string;
  readonly give: (entries: AgentSecretGuardSnapshot['values']) => void;
  readonly lost: () => void;
}

export interface DaemonSecretGuard extends ChatSecretValueSource {
  sync(snapshot: AgentSecretGuardSnapshot, leaseId: string): void;
  leaseEnded(leaseId: string): void;
  current(): boolean;
  heldSince(time: number): boolean;
  chatHasNoSavedSecrets(chat: ChatSecretPresenceScope): Promise<boolean>;
  watchCodex(request: CommandRequest): () => void;
  covers(
    chat: Pick<ChatSecretPresenceScope, 'projectId' | 'worktreeId'>,
  ): boolean;
  readRedirect(
    filePath: unknown,
    cwd: string | undefined,
  ): Promise<string | null>;
  denyRules(): string[];
  isAmbientFile(path: string): boolean;
  viewSecrets(
    nothingSaved: () => Promise<boolean>,
  ): Promise<ViewSecrets | undefined>;
}

export interface ViewSecrets {
  readonly groups: readonly Record<string, string>[];
  readonly files: ReadonlySet<string>;
}

interface Earlier {
  readonly values: AgentSecretGuardSnapshot['values'];
  readonly until: number;
}

const EARLIER_VALUES_MS = 7 * 24 * 60 * 60_000;

function blockedIn(
  { blocked }: Known,
  {
    projectId,
    worktreeId,
  }: Pick<ChatSecretPresenceScope, 'projectId' | 'worktreeId'>,
  root?: string,
): boolean {
  return blocked.some(
    (each) =>
      (each.projectId === projectId && each.worktreeId === worktreeId) ||
      (root !== undefined &&
        each.path !== undefined &&
        isInsideFolder(root, each.path)),
  );
}

export async function daemonSecretsKept(
  guard: Pick<DaemonSecretGuard, 'isLoaded' | 'valuesToHide'>,
  dataRoot: string,
  chat: ChatSecretPresenceScope,
): Promise<boolean> {
  try {
    if (!guard.isLoaded() || guard.valuesToHide(chat).length > 0) return true;
    const presence = await readChatSecretPresence({ dataRoot, scope: chat });
    return Object.values(presence).some((state) => state !== 'absent');
  } catch {
    return true;
  }
}

export function createDaemonSecretGuard(
  canonicalDataRoot: string,
  dataRoot: string = canonicalDataRoot,
  now: () => number = Date.now,
): DaemonSecretGuard {
  const ambientUnder = (root: string): string =>
    join(agentSecretsDirUnder(root), 'ambient');
  const ambientDir = ambientUnder(canonicalDataRoot);
  let known: Known | undefined;
  let lastHeld = Number.NEGATIVE_INFINITY;
  const holds = (): boolean =>
    known !== undefined &&
    (!known.readable || known.values.length > 0 || known.blocked.length > 0);
  let earlier: Earlier[] = [];
  let groups: Array<Record<string, string>> = [];
  let owner: string | undefined;
  const watching = new Set<CommandRequest>();
  const notify = (snapshot?: AgentSecretGuardSnapshot): void => {
    for (const request of [...watching]) {
      const { chat, cwd, launchId, give, lost } = request;
      if (!snapshot || !known || blockedIn(known, chat, cwd)) {
        lost();
        continue;
      }
      const grant = snapshot.codex;
      if (!grant || grant.launchId !== launchId) continue;
      const { scope, indices } = grant;
      const values = indices.flatMap((index) => {
        const entry = snapshot.values[index];
        return entry ? [entry] : [];
      });
      if (
        scope.projectId !== chat.projectId ||
        scope.worktreeId !== chat.worktreeId ||
        scope.chatId !== chat.chatId ||
        !values.length ||
        values.length !== indices.length
      ) {
        lost();
        continue;
      }
      const unseen = values.filter(
        ({ name, value }) =>
          !earlier.some((item) =>
            item.values.some(
              (entry) => entry.name === name && entry.value === value,
            ),
          ),
      );
      if (unseen.length)
        earlier.push({ values: unseen, until: now() + EARLIER_VALUES_MS });
      give(values);
    }
  };

  const regroup = (): void => {
    earlier = earlier.filter(({ until }) => until > now());
    groups = [];
    for (const { values } of known ? [...earlier, known] : earlier)
      for (const { name, value } of values)
        addSecretToGroups(groups, name, value);
  };

  return {
    sync: (snapshot, leaseId) => {
      if (
        known?.epoch === snapshot.epoch &&
        snapshot.revision <= known.revision
      )
        return;
      if (known && known.epoch !== snapshot.epoch)
        earlier.push({
          values: known.values,
          until: now() + EARLIER_VALUES_MS,
        });
      if (holds()) lastHeld = now();
      const changed = owner !== leaseId || known?.epoch !== snapshot.epoch;
      known = {
        epoch: snapshot.epoch,
        revision: snapshot.revision,
        readable: snapshot.readable,
        values: snapshot.values,
        blocked: snapshot.blocked,
        files: new Set(snapshot.files),
      };
      regroup();
      owner = leaseId;
      notify(changed || !known.readable ? undefined : snapshot);
    },
    leaseEnded: (leaseId) => {
      if (owner === leaseId) {
        owner = undefined;
        notify();
      }
    },
    heldSince: (time) => holds() || lastHeld >= time,
    chatHasNoSavedSecrets: async (scope) => {
      const presence = await readChatSecretPresence({ dataRoot, scope });
      return (
        presence.current === 'absent' && presence.currentAmbient === 'absent'
      );
    },
    watchCodex: (listener) => {
      watching.add(listener);
      return () => void watching.delete(listener);
    },
    current: () => owner !== undefined && known?.readable === true,
    covers: (chat) => known?.readable === true && !blockedIn(known, chat),
    isLoaded: () => known?.readable !== false,
    valuesToHide: (chat, root) => {
      if (!known) return [];
      if (blockedIn(known, chat, root))
        throw new Error('A chat secret value could not be read.');
      if (earlier.some(({ until }) => until <= now())) regroup();
      return groups;
    },
    readRedirect: (filePath, cwd) =>
      secretFileReadRedirectFor(
        (path) =>
          namesOfSecretFile(path).some((name) => known?.files.has(name)),
        filePath,
        cwd,
      ),
    viewSecrets: async (nothingSaved) => {
      const clear = owner !== undefined || (await nothingSaved());
      if (known && (!known.readable || known.blocked.length > 0))
        return undefined;
      if (earlier.some(({ until }) => until <= now())) regroup();
      if (!clear || (owner === undefined && groups.length > 0))
        return undefined;
      return { groups, files: known?.files ?? new Set() };
    },
    denyRules: () =>
      [...new Set([ambientDir, ambientUnder(dataRoot)])].flatMap(
        ambientSecretDenyRulesFor,
      ),
    isAmbientFile: (path) =>
      isInsideFolder(ambientDir, path) &&
      relative(ambientDir, path).split(/[\\/]/).length === 2,
  };
}
