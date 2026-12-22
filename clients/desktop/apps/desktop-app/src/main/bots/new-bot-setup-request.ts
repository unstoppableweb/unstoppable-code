/**
 * CAN-10626 (R-B6a): a Bot proposal card's Set up, checked again in main
 * before the main window opens the New Bot setup. The request names the
 * proposal; a bad name refuses it. Each prefill field is read on its own, and
 * one that doesn't pass is dropped, so the setup opens with the rest. Only
 * the four fields are read: nothing else the request carries reaches the
 * setup, and nothing in it turns anything on (R-B6c).
 */
import { BotProposalIdSchema } from '@canopy/core-runtime/node/bots/proposal-store';
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BOT_PLACEMENT_MAX_PINS,
  BOT_PROJECT_ID_MAX_LENGTH,
  BotGlyphWriteSchema,
} from '@canopy/protocol/canopy-core';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type {
  NewBotSetupPrefill,
  NewBotSetupRequest,
} from '@canopy/desktop-shared/types';
import { validateId } from '../lib/validation';

/** An own field of a plain request object; nothing from its prototype. */
function field(value: unknown, key: string): unknown {
  if (
    typeof value !== 'object' ||
    value === null ||
    !Object.prototype.hasOwnProperty.call(value, key)
  )
    return undefined;
  const read: unknown = Reflect.get(value, key);
  return read;
}

function isValidId(value: unknown, label: string): value is string {
  if (typeof value !== 'string') return false;
  try {
    validateId(value, label);
    return true;
  } catch {
    return false;
  }
}

/** One line, at most `max` characters; empty is none. */
function oneLine(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const line = value.replace(/\s+/g, ' ').trim().slice(0, max).trimEnd();
  return line === '' ? null : line;
}

/** A proposal's avatar: an icon or one emoji, never image bytes. */
function readGlyph(value: unknown): BotGlyph | null {
  const parsed = BotGlyphWriteSchema.safeParse(value);
  return parsed.success &&
    (parsed.data.kind === 'icon' || parsed.data.kind === 'emoji')
    ? parsed.data
    : null;
}

/** Saved projects only, in order, once each; one that can't be checked is dropped. */
async function readPins(
  value: unknown,
  projectExists?: (projectId: string) => Promise<boolean>,
): Promise<string[]> {
  if (!Array.isArray(value)) return [];
  const candidates = [
    ...new Set(
      value.filter(
        (pin): pin is string =>
          isValidId(pin, 'projectId') &&
          pin.length <= BOT_PROJECT_ID_MAX_LENGTH &&
          !isBotProjectId(pin),
      ),
    ),
  ].slice(0, BOT_PLACEMENT_MAX_PINS);
  if (candidates.length === 0) return [];
  if (!projectExists) {
    // One owner query for the entire prefill. As with an unreadable index,
    // a daemon outage leaves the rest of the proposal usable.
    try {
      const { readBotSetupPinsInDaemon } =
        await import('../lib/daemon-bot-setup-route');
      return await readBotSetupPinsInDaemon(candidates);
    } catch {
      return [];
    }
  }
  const saved = await Promise.all(
    candidates.map((pin) => projectExists(pin).catch(() => false)),
  );
  return candidates.filter((_pin, index) => saved[index] === true);
}

/** The checked request, or null when it doesn't name a proposal. */
export async function readNewBotSetupRequest(
  value: unknown,
  projectExists?: (projectId: string) => Promise<boolean>,
): Promise<NewBotSetupRequest | null> {
  const ref = field(value, 'proposalRef');
  const chatId = field(ref, 'chatId');
  const proposalId = BotProposalIdSchema.safeParse(field(ref, 'proposalId'));
  if (!isValidId(chatId, 'chatId') || !proposalId.success) return null;
  const prefill = field(value, 'prefill');
  const checked: NewBotSetupPrefill = {
    name: oneLine(field(prefill, 'name'), BOT_NAME_MAX_LENGTH),
    glyph: readGlyph(field(prefill, 'glyph')),
    job: oneLine(field(prefill, 'job'), BOT_DESCRIPTION_MAX_LENGTH),
    pins: await readPins(field(prefill, 'pins'), projectExists),
  };
  return {
    proposalRef: { chatId, proposalId: proposalId.data },
    prefill: checked,
  };
}
