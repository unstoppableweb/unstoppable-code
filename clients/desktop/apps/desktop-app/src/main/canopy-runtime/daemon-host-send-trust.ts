import { AsyncLocalStorage } from 'node:async_hooks';

/*
 * CAN-9908: the one way a `core.chat.message.send` carrying main's own facts
 * (`hostSend`) passes main's chat messaging route. Only `routeChatSendToDaemon`
 * opens this scope, for a trusted host send it built itself, around its own
 * dispatch. A window, renderer relay, Remote Control, Portal or MCP caller
 * dispatching the instruction runs outside it, so a `hostSend` it names is
 * refused typed, never relayed on main's proven peer.
 */
const trustedFeature = new AsyncLocalStorage<string>();

/** Runs `send` as main's own trusted host send for `feature`. */
export function runAsTrustedHostSend<Result>(
  feature: string,
  send: () => Promise<Result>,
): Promise<Result> {
  return trustedFeature.run(feature, send);
}

/** The feature of the trusted host send this call runs in, else undefined. */
export function trustedHostSendFeature(): string | undefined {
  return trustedFeature.getStore();
}
