import { AsyncLocalStorage } from 'node:async_hooks';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';

export interface AgentPlace {
  readonly workspaceId: string;
  readonly worktreeId: string;
}

interface AgentPlaceMark {
  readonly caller: CanopyCallerDescriptor;
  readonly place: AgentPlace;
  consumed: boolean;
}

const marks = new AsyncLocalStorage<AgentPlaceMark>();

export function withAgentPlace<Result>(
  caller: CanopyCallerDescriptor,
  place: AgentPlace,
  dispatch: () => Promise<Result>,
): Promise<Result> {
  return marks.run({ caller, place, consumed: false }, dispatch);
}

export function consumeAgentPlace(
  caller: CanopyCallerDescriptor,
): AgentPlace | undefined {
  const mark = marks.getStore();
  if (
    mark === undefined ||
    mark.consumed ||
    mark.caller.principalId !== caller.principalId ||
    mark.caller.clientInstanceId !== caller.clientInstanceId ||
    mark.caller.authorityId !== caller.authorityId ||
    mark.caller.interfaceKind !== caller.interfaceKind
  )
    return undefined;
  mark.consumed = true;
  return mark.place;
}
