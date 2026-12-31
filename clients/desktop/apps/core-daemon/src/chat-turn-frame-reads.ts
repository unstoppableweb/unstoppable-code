import { CanopyOperationError, type RuntimeModule } from '@canopy/core-runtime';
import { CORE_CHAT_TURN_EVENT_FAMILY } from '@canopy/core-runtime/node/chat/host/turn-frames';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';

/*
 * CAN-9909: who may read a daemon chat host's turn frames. The frames go out
 * as `core.chat.turn.frame` on the daemon's one `core.events` journal, and
 * `core.events.read` reaches every same-user peer with W5 (tracked debt
 * before W15). So a subscription that names the chat turn family also needs
 * this marker, which only the launching desktop's proven peer holds (peer and
 * no window). The owner connection holds no `core.events.read`, so it never
 * subscribes; windows, the bridge, Portal and the CLI are refused. Nothing
 * else changes: a subscription to any other family is served as before.
 */

const SUBSCRIBE = 'core.events.subscribe';

/** The marker only the launching desktop's proven peer holds. */
export const DAEMON_CHAT_TURN_FRAME_READ_GRANT = 'core.chat.turnFrame.read';

export const DAEMON_CHAT_TURN_FRAME_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [DAEMON_CHAT_TURN_FRAME_READ_GRANT];

/** Dot-boundary prefix either way: the family, a refinement, or a parent. */
function overlaps(family: string, root: string): boolean {
  return (
    family === root ||
    family.startsWith(`${root}.`) ||
    root.startsWith(`${family}.`)
  );
}

/** Whether a subscription's params name the chat turn family; malformed params are left to the handler. */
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

/**
 * The modules with `core.events.subscribe` wrapped, so a subscription that
 * names the chat turn family is refused before the handler runs unless its
 * caller holds the marker. Only narrows: every other subscription, and every
 * other operation, reaches its handler unchanged.
 */
export function guardChatTurnFrameReads(
  modules: readonly RuntimeModule[],
  /** Whether the chat host publishes turn frames here; if not, unchanged. */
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
              !context.caller.grants.includes(DAEMON_CHAT_TURN_FRAME_READ_GRANT)
            )
              throw refusal();
            return subscribe(params, context, sink);
          },
        },
      },
    };
  });
}
