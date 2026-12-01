import { createHash } from 'node:crypto';
import { Prisma } from '../../../generated/client';
import { isCanonicalUuid } from '@/lib/oauth-server/contract';
import { prisma } from '@/lib/prisma';
import { canonicalJson } from './audit';
import type { ServerAuthorizedToolContext } from './types';

const CURSOR_TTL_MS = 24 * 60 * 60 * 1000;
const CURSOR_SCRUB_BATCH_SIZE = 500;

type JsonNestedValue = Prisma.InputJsonValue | null;

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function nestedJsonValue(
  value: unknown,
  ancestors: Set<object>,
): JsonNestedValue {
  if (value === null) return null;
  if (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    typeof value === 'number'
  ) {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new TypeError('Cursor JSON cannot contain a non-finite number.');
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      throw new TypeError('Cursor JSON cannot contain a cycle.');
    }
    ancestors.add(value);
    const result: JsonNestedValue[] = [];
    for (const entry of value) {
      const nestedEntry: unknown = entry;
      result.push(nestedJsonValue(nestedEntry, ancestors));
    }
    ancestors.delete(value);
    return result;
  }
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Cursor JSON must contain only plain objects.');
    }
    if (ancestors.has(value)) {
      throw new TypeError('Cursor JSON cannot contain a cycle.');
    }
    ancestors.add(value);
    const result: { [key: string]: JsonNestedValue } = {};
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !descriptor.enumerable) continue;
      if (!('value' in descriptor)) {
        throw new TypeError('Cursor JSON cannot contain accessors.');
      }
      const entry: unknown = descriptor.value;
      Object.defineProperty(result, key, {
        value: nestedJsonValue(entry, ancestors),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    ancestors.delete(value);
    return result;
  }
  throw new TypeError('Cursor value must be valid JSON.');
}

function toPrismaJson(
  value: unknown,
): Prisma.InputJsonValue | Prisma.JsonNullValueInput {
  if (value === null) return Prisma.JsonNull;
  const converted = nestedJsonValue(value, new Set());
  return converted === null ? Prisma.JsonNull : converted;
}

function bindingHash(binding: unknown): string {
  return sha256(canonicalJson(binding));
}

export async function createToolCursor(
  context: ServerAuthorizedToolContext,
  input: { toolName: string; binding: unknown; payload: unknown },
): Promise<string> {
  const db = context.db ?? prisma;
  const created = await db.agentToolCursor.create({
    data: {
      agentConnectionId: context.connection.id,
      toolName: input.toolName,
      bindingHash: bindingHash(input.binding),
      payload: toPrismaJson(input.payload),
      expiresAt: new Date(context.now.getTime() + CURSOR_TTL_MS),
      createdAt: context.now,
    },
    select: { externalId: true },
  });
  return created.externalId;
}

export async function readToolCursor(
  context: ServerAuthorizedToolContext,
  input: { toolName: string; cursor: string; binding: unknown },
): Promise<unknown | null> {
  if (!isCanonicalUuid(input.cursor)) return null;
  const db = context.db ?? prisma;
  const row = await db.agentToolCursor.findFirst({
    where: {
      externalId: input.cursor,
      agentConnectionId: context.connection.id,
      toolName: input.toolName,
      bindingHash: bindingHash(input.binding),
      expiresAt: { gt: context.now },
    },
    select: { payload: true },
  });
  return row?.payload ?? null;
}

export async function scrubToolCursors(now: Date): Promise<number> {
  let deletedCount = 0;
  for (;;) {
    const expired = await prisma.agentToolCursor.findMany({
      where: { expiresAt: { lte: now } },
      orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
      take: CURSOR_SCRUB_BATCH_SIZE,
      select: { id: true },
    });
    if (expired.length === 0) return deletedCount;

    const deleted = await prisma.agentToolCursor.deleteMany({
      where: {
        id: { in: expired.map(({ id }) => id) },
        expiresAt: { lte: now },
      },
    });
    deletedCount += deleted.count;
  }
}
