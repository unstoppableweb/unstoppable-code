import { z } from 'zod';
import {
  OutputAppendEncoder,
  OutputReassembler,
} from '@canopy/desktop-shared/lib/output-append';
import type { RemoteSurface } from '@canopy/desktop-shared/remote-control/surfaces';

const MAX_OUTPUT = 256 * 1024;
const MAX_COMMANDS = 16;
const revision = z.number().int().positive().safe();
const encodedOutput = z.union([
  z.strictObject({ rev: revision, full: z.string().max(MAX_OUTPUT) }),
  z.strictObject({
    rev: revision,
    baseRev: revision,
    baseLength: z.number().int().nonnegative().max(MAX_OUTPUT),
    keep: z.literal(0),
    from: z.literal(0),
    text: z.string().max(MAX_OUTPUT),
  }),
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapEntries(value: unknown, map: (entry: unknown) => unknown): unknown {
  if (!Array.isArray(value)) return value;
  const entries: readonly unknown[] = value;
  let changed: unknown[] | undefined;
  for (const [index, entry] of entries.entries()) {
    const next = map(entry);
    if (entry === next) continue;
    changed ??= entries.slice();
    changed[index] = next;
  }
  return changed ?? value;
}

function mapOutputs(
  args: unknown[],
  surface: RemoteSurface | undefined,
  transform: (key: string, value: unknown) => unknown,
): unknown[] {
  const [event] = args;
  if (
    args.length !== 1 ||
    !isRecord(event) ||
    typeof event.projectId !== 'string' ||
    typeof event.worktreeId !== 'string'
  )
    return args;

  const changes = mapEntries(event.changes, (change) => {
    if (!isRecord(change) || typeof change.chatId !== 'string') return change;
    const mapMessage = (message: unknown): unknown => {
      if (!isRecord(message) || typeof message.id !== 'string') return message;
      const blocks = mapEntries(message.blocks, (block) => {
        if (
          !isRecord(block) ||
          block.type !== 'tool_result' ||
          block.toolName !== 'command' ||
          typeof block.toolUseId !== 'string'
        )
          return block;
        const key = JSON.stringify([
          surface,
          event.projectId,
          event.worktreeId,
          change.chatId,
          message.id,
          block.toolUseId,
        ]);
        const output = transform(key, block.output);
        return output === block.output ? block : { ...block, output };
      });
      return blocks === message.blocks ? message : { ...message, blocks };
    };
    if (change.type === 'message.upserted') {
      const message = mapMessage(change.message);
      return message === change.message ? change : { ...change, message };
    }
    if (change.type === 'messages.replaced') {
      const messages = mapEntries(change.messages, mapMessage);
      return messages === change.messages ? change : { ...change, messages };
    }
    return change;
  });
  return changes === event.changes ? args : [{ ...event, changes }];
}

export class CommandOutputEncoder {
  private rev = 0;
  private readonly encoder = new OutputAppendEncoder<string>({
    nextRev: (): number => ++this.rev,
    maxKeys: MAX_COMMANDS,
  });

  encode(args: unknown[], surface: RemoteSurface | undefined): unknown[] {
    let count = 0;
    return mapOutputs(args, surface, (key, value) => {
      if (
        typeof value !== 'string' ||
        value.length < 128 ||
        value.length > MAX_OUTPUT ||
        key.length > 4096 ||
        count >= MAX_COMMANDS
      )
        return value;
      count++;
      const step = this.encoder.encode(key, value);
      return step.kind === 'full'
        ? { rev: step.rev, full: value }
        : step.append;
    });
  }

  clear(): void {
    this.encoder.clear();
  }
}

export class CommandOutputDecoder {
  private readonly decoder = new OutputReassembler<string>({
    maxKeys: MAX_COMMANDS,
  });

  decode(
    args: unknown[],
    surface: RemoteSurface | undefined,
  ): unknown[] | null {
    let count = 0;
    let valid = true;
    const result = mapOutputs(args, surface, (key, output) => {
      if (!valid || typeof output === 'string') return output;
      count++;
      if (count <= MAX_COMMANDS && key.length <= 4096) {
        const parsed = encodedOutput.safeParse(output);
        if (parsed.success) {
          const step = parsed.data;
          if ('full' in step) {
            this.decoder.full(key, step.full, step.rev);
            return step.full;
          }
          if (step.baseLength + step.text.length <= MAX_OUTPUT) {
            const restored = this.decoder.apply(key, step);
            if (restored.status === 'applied') return restored.value;
          }
        }
      }
      valid = false;
      return output;
    });
    return valid ? result : null;
  }
}
