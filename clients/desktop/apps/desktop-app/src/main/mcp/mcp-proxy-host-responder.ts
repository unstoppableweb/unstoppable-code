import {
  McpProxyHostMessageSchema,
  McpProxyHostReplySchema,
  type McpProxyHostReply,
  type McpProxyHostRequest,
  type McpProxyState,
} from '@canopy/protocol/canopy-core';

/*
 * CAN-9911: Electron main's responder for
 * `core.catalog.mcpServer.proxyHost.requests`. core-daemon owns the MCP proxy
 * port preference and decides each change; main keeps the loopback listener
 * (McpHttpProxyService) and only runs the four closed listener methods the
 * daemon asks for. Each reply carries the listener state or a bounded,
 * screened error message; route ids, headers, tokens and OAuth codes never
 * leave main. A request already past its deadline does not run, and a reply
 * that is late once the method ran is not sent: the daemon has settled it.
 */

/** What the responder needs from main's listener. */
export interface McpProxyListener {
  getState(): McpProxyState;
  setPreferredPort(port: number): void;
  isRunning(): boolean;
  assertPortAvailable(port: number): Promise<void>;
  updatePort(port: number): Promise<void>;
}

export interface McpProxyHostResponder {
  handle(
    request: McpProxyHostRequest,
    respond: (reply: McpProxyHostReply, deadlineAtMs: number) => Promise<void>,
  ): Promise<void>;
  stop(): void;
}

const FALLBACK_MESSAGE = 'Could not apply MCP proxy port.';

/** The listener's own text when it may cross, else a fixed one. */
function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : '';
  const parsed = McpProxyHostMessageSchema.safeParse(text);
  return parsed.success ? parsed.data : FALLBACK_MESSAGE;
}

async function defaultListener(): Promise<McpProxyListener> {
  const { getMcpHttpProxyService } = await import('./http-proxy-service');
  return getMcpHttpProxyService();
}

export function createMcpProxyHostResponder(
  deps: {
    readonly now?: () => number;
    readonly listener?: () => Promise<McpProxyListener>;
  } = {},
): McpProxyHostResponder {
  const now = deps.now ?? Date.now;
  const listenerOf = deps.listener ?? defaultListener;
  let stopped = false;

  const run = async (
    request: McpProxyHostRequest,
  ): Promise<McpProxyHostReply> => {
    const head = { parentId: request.parentId, requestId: request.requestId };
    const listener = await listenerOf();
    const { port } = request.params;
    switch (request.method) {
      case 'checkPort':
        try {
          await listener.assertPortAvailable(port);
        } catch (error) {
          return {
            ...head,
            method: 'checkPort',
            ok: false,
            reason: 'portInUse',
            message: messageOf(error),
          };
        }
        return { ...head, method: 'checkPort', ok: true, result: {} };
      case 'setPreferredPort':
        listener.setPreferredPort(port);
        return {
          ...head,
          method: 'setPreferredPort',
          ok: true,
          result: listener.getState(),
        };
      case 'bindPort':
        try {
          if (listener.isRunning()) await listener.updatePort(port);
          else listener.setPreferredPort(port);
        } catch (error) {
          return {
            ...head,
            method: 'bindPort',
            ok: false,
            reason: 'failed',
            message: messageOf(error),
          };
        }
        return {
          ...head,
          method: 'bindPort',
          ok: true,
          result: listener.getState(),
        };
      case 'restorePreferredPort':
        // A running listener already moved back when its rebind failed.
        if (!listener.isRunning()) listener.setPreferredPort(port);
        return {
          ...head,
          method: 'restorePreferredPort',
          ok: true,
          result: listener.getState(),
        };
    }
  };

  return {
    async handle(request, respond) {
      if (stopped) return;
      const refusal = (
        reason: 'unavailable' | 'expired',
      ): McpProxyHostReply => ({
        parentId: request.parentId,
        requestId: request.requestId,
        method: request.method,
        ok: false,
        reason,
      });
      let reply: McpProxyHostReply;
      if (now() >= request.deadlineAtMs) {
        reply = refusal('expired');
      } else {
        try {
          reply = await run(request);
        } catch {
          reply = refusal('unavailable');
        }
        // Late: the daemon has already settled this request.
        if (stopped || now() >= request.deadlineAtMs) return;
      }
      const checked = McpProxyHostReplySchema.safeParse(reply);
      try {
        await respond(
          checked.success ? checked.data : refusal('unavailable'),
          request.deadlineAtMs,
        );
      } catch {
        // The daemon settles a lost reply as outcome-unknown itself.
      }
    },
    stop() {
      stopped = true;
    },
  };
}
