import { getDesktopNodeRuntime } from '../../lib/node-runtime';
import { cleanTrustedNodeEnvironment } from '@canopy/core-runtime/node/trusted-node-environment';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { z } from 'zod';

interface FileIdentity {
  dev: number;
  ino: number;
}

export interface CommitRequest {
  tempName: string;
  temp: FileIdentity;
  name: string;
  overwrite: boolean;
}

const outcomeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('committed') }),
  z.object({
    type: z.literal('refused'),
    reason: z.enum([
      'bad_request',
      'temp_changed',
      'folder_at_name',
      'not_placed',
    ]),
  }),
  z.object({ type: z.literal('failed'), code: z.string() }),
]);
const boundSchema = z.object({
  type: z.literal('bound'),
  dev: z.number(),
  ino: z.number(),
});

export type CommitOutcome = z.infer<typeof outcomeSchema>;

export interface BoundFolder {
  readonly identity: FileIdentity;
  commit(request: CommitRequest): Promise<CommitOutcome>;
  close(): void;
}

const HELPER_TIMEOUT_MS = 30_000;

const COMMIT_SCRIPT = String.raw`
const { linkSync, lstatSync, renameSync, unlinkSync } = require('node:fs');

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}
function codeOf(error) {
  return error && typeof error === 'object' && 'code' in error
    ? String(error.code)
    : 'UNKNOWN';
}
function bare(name) {
  return (
    typeof name === 'string' &&
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    !/[\\/\0]/.test(name)
  );
}
function holdsCopy(name, temp) {
  try {
    const stat = lstatSync(name);
    return stat.isFile() && stat.dev === temp.dev && stat.ino === temp.ino;
  } catch {
    return false;
  }
}
function commit(request) {
  const temp = request && request.temp;
  if (
    !bare(request && request.tempName) ||
    !bare(request && request.name) ||
    !temp ||
    typeof temp.dev !== 'number' ||
    typeof temp.ino !== 'number'
  )
    return { type: 'refused', reason: 'bad_request' };
  const { tempName, name, overwrite } = request;
  if (!holdsCopy(tempName, temp))
    return { type: 'refused', reason: 'temp_changed' };
  let outcome = { type: 'committed' };
  try {
    if (overwrite === true) {
      let existing;
      try {
        existing = lstatSync(name);
      } catch (error) {
        if (codeOf(error) !== 'ENOENT') throw error;
      }
      if (existing && existing.isDirectory())
        outcome = { type: 'refused', reason: 'folder_at_name' };
      else renameSync(tempName, name);
    } else {
      linkSync(tempName, name);
    }
  } catch (error) {
    outcome = { type: 'failed', code: codeOf(error) };
  }
  if (outcome.type === 'committed' && !holdsCopy(name, temp))
    outcome = { type: 'refused', reason: 'not_placed' };
  if (holdsCopy(tempName, temp)) {
    try {
      unlinkSync(tempName);
    } catch {
    }
  }
  return outcome;
}

const here = lstatSync('.');
send({ type: 'bound', dev: here.dev, ino: here.ino });
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  const end = input.indexOf('\n');
  if (end === -1) return;
  process.stdin.destroy();
  let request;
  try {
    request = JSON.parse(input.slice(0, end));
  } catch {
    request = undefined;
  }
  send(commit(request));
});
`;

function parsed<T>(schema: z.ZodType<T>, line: string): T {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error('The commit helper sent an unreadable reply.');
  }
  const result = schema.safeParse(value);
  if (!result.success)
    throw new Error('The commit helper sent an unexpected reply.');
  return result.data;
}

export async function bindFolder(folder: string): Promise<BoundFolder> {
  const child = spawn(
    (await getDesktopNodeRuntime()).nodeProcess.command,
    ['--disable-sigusr1', '--input-type=commonjs', '--eval', COMMIT_SCRIPT],
    {
      cwd: folder,
      env: cleanTrustedNodeEnvironment(process.env),
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    },
  );
  const reader = createInterface({ input: child.stdout });
  const lines = reader[Symbol.asyncIterator]();
  let timer: NodeJS.Timeout | undefined;
  const stopped = new Promise<never>((_, reject) => {
    child.once('error', reject);
    timer = setTimeout(() => {
      reject(new Error('The commit helper did not reply in time.'));
    }, HELPER_TIMEOUT_MS);
    timer.unref();
  });
  stopped.catch(() => undefined);
  child.stdin.on('error', () => undefined);
  const finish = (): void => {
    clearTimeout(timer);
    reader.close();
    child.kill();
  };
  const nextLine = async (): Promise<string> => {
    const line = await Promise.race([lines.next(), stopped]);
    if (line.done) throw new Error('The commit helper stopped.');
    return line.value;
  };
  try {
    const bound = parsed(boundSchema, await nextLine());
    return {
      identity: { dev: bound.dev, ino: bound.ino },
      async commit(request): Promise<CommitOutcome> {
        child.stdin.end(`${JSON.stringify(request)}\n`);
        try {
          return parsed(outcomeSchema, await nextLine());
        } finally {
          finish();
        }
      },
      close: finish,
    };
  } catch (error) {
    finish();
    throw error;
  }
}
