import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';

export interface StdioJsonRpcSession {
  send(message: unknown): Promise<void>;
  onMessage(listener: (message: unknown) => void): void;
  onClose(listener: () => void): void;
  close(): Promise<void>;
}

export async function openStdioJsonRpcSession(launch: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}): Promise<StdioJsonRpcSession> {
  const transport = new StdioClientTransport({
    command: launch.command,
    args: [...launch.args],
    ...(launch.cwd === undefined ? {} : { cwd: launch.cwd }),
    ...(launch.env === undefined ? {} : { env: { ...launch.env } }),
    stderr: 'ignore',
  });
  const messageListeners = new Set<(message: unknown) => void>();
  const closeListeners = new Set<() => void>();
  let closed = false;
  transport.onmessage = (message): void => {
    for (const listener of messageListeners) listener(message);
  };
  transport.onclose = (): void => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) listener();
  };
  await transport.start();
  return {
    send: (message) => transport.send(JSONRPCMessageSchema.parse(message)),
    onMessage: (listener) => {
      messageListeners.add(listener);
    },
    onClose: (listener) => {
      if (closed) listener();
      else closeListeners.add(listener);
    },
    close: () => transport.close(),
  };
}
