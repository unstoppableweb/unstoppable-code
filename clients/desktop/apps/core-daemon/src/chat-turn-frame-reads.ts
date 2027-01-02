import { CanopyOperationError, type RuntimeModule } from '@canopy/core-runtime';
import { canopyScopedCall } from '@canopy/core-runtime/node';
import { CORE_CHAT_TURN_EVENT_FAMILY } from '@canopy/core-runtime/node/chat/host/turn-frames';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { SCOPED_CALLER_FAMILIES } from './scoped-caller-families';

const SUBSCRIBE = 'core.events.subscribe';

export const DAEMON_CHAT_TURN_FRAME_READ_GRANT = 'core.chat.turnFrame.read';

export const DAEMON_CHAT_TURN_FRAME_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [DAEMON_CHAT_TURN_FRAME_READ_GRANT];

function overlaps(family: string, root: string): boolean {
  return (
    family === root ||
    family.startsWith(`${root}.`) ||
    root.startsWith(`${family}.`)
  );
}

export function namesChatTurnFrames(params: unknown): boolean {
  if (typeof params !== 'object' || params === null) return false;
  const families: unknown = Reflect.get(params, 'families');
  return (
    Array.isArray(families) &&
    families.some(
      (family) =>
        typeof family === 'string' &&
        overlaps(family, CORE_CHAT_TURN_EVENT_FAMILY),
    )
  );
}

function refusal(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message: 'Chat turn frames are read only by the desktop that runs them.',
    retry: { kind: 'never' },
  });
}

export function guardChatTurnFrameReads(
  modules: readonly RuntimeModule[],
  framesServed: boolean,
): RuntimeModule[] {
  if (!framesServed) return [...modules];
  return modules.map((module) => {
    const subscribe = module.handlers.streams[SUBSCRIBE];
    if (!subscribe) return module;
    return {
      ...module,
      handlers: {
        ...module.handlers,
        streams: {
          ...module.handlers.streams,
          [SUBSCRIBE]: (params, context, sink) => {
            if (
              namesChatTurnFrames(params) &&
              !context.caller.grants.includes(
                DAEMON_CHAT_TURN_FRAME_READ_GRANT,
              ) &&
              !canopyScopedCall(context, SCOPED_CALLER_FAMILIES.events)
            )
              throw refusal();
            return subscribe(params, context, sink);
          },
        },
      },
    };
  });
}
