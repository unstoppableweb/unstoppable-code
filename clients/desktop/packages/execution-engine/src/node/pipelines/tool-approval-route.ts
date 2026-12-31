import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import {
  TOOL_NOT_CHECKED,
  type ToolApprovalCall,
} from '@canopy/execution-engine/builtin-actions/agent-prompt/tool-approvals';

const MAX_BODY_BYTES = 4 * 1024 * 1024;

export interface ToolApprovalRoute {
  readonly url: string;
  readonly token: string;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readCall(
  request: IncomingMessage,
): Promise<ToolApprovalCall | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += part.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(part);
  }
  const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!isRecord(body)) return undefined;
  const { toolName, toolInput, toolUseId, cwd } = body;
  return typeof toolName === 'string' &&
    typeof toolUseId === 'string' &&
    typeof cwd === 'string'
    ? { toolName, toolInput, toolUseId, cwd }
    : undefined;
}

export async function startToolApprovalRoute(
  denialOf: (
    call: ToolApprovalCall,
    signal: AbortSignal,
  ) => Promise<string | null>,
): Promise<ToolApprovalRoute> {
  const token = randomBytes(32).toString('base64url');
  const expected = Buffer.from(`Bearer ${token}`, 'utf8');
  const path = `/tool-calls/${randomBytes(16).toString('hex')}`;
  const answer = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const given = Buffer.from(request.headers.authorization ?? '', 'utf8');
    if (
      request.url !== path ||
      request.method !== 'POST' ||
      given.length !== expected.length ||
      !timingSafeEqual(given, expected)
    ) {
      response.writeHead(404).end();
      return;
    }
    const gone = new AbortController();
    response.once('close', () => gone.abort());
    let denial: string | null = TOOL_NOT_CHECKED;
    try {
      const call = await readCall(request);
      if (call) denial = await denialOf(call, gone.signal);
    } catch {
      denial = TOOL_NOT_CHECKED;
    }
    response
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ denial }));
  };
  const server = createServer((request, response) => {
    answer(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('The tool approval route has no port.');
  }
  return {
    url: `http://127.0.0.1:${String(address.port)}${path}`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
