import {
  McpProxyHostMessageSchema,
  McpProxyHostReplySchema,
  type McpProxyHostReply,
  type McpProxyHostRequest,
} from '@canopy/protocol/canopy-core';

export interface McpProxyHostResponder {
  handle(
    request: McpProxyHostRequest,
    respond: (reply: McpProxyHostReply, deadlineAtMs: number) => Promise<void>,
  ): Promise<void>;
  stop(): void;
}

const FALLBACK_MESSAGE = 'Could not apply MCP proxy port.';

function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : '';
  const parsed = McpProxyHostMessageSchema.safeParse(text);
  return parsed.success ? parsed.data : FALLBACK_MESSAGE;
}

export function createMcpProxyHostResponder(): McpProxyHostResponder {
  let stopped = false;

  const run = async (
    request: McpProxyHostRequest,
  ): Promise<McpProxyHostReply> => {
    const head = { parentId: request.parentId, requestId: request.requestId };
    const { getMcpHttpProxyService } = await import('./http-proxy-service');
    const listener = getMcpHttpProxyService();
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
      if (Date.now() >= request.deadlineAtMs) {
        reply = refusal('expired');
      } else {
        try {
          reply = await run(request);
        } catch {
          reply = refusal('unavailable');
        }
        if (stopped || Date.now() >= request.deadlineAtMs) return;
      }
      const checked = McpProxyHostReplySchema.safeParse(reply);
      try {
        await respond(
          checked.success ? checked.data : refusal('unavailable'),
          request.deadlineAtMs,
        );
      } catch {}
    },
    stop() {
      stopped = true;
    },
  };
}
