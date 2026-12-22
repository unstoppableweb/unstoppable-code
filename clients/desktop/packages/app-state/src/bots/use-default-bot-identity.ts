'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BotsClient,
  BotsSnapshot,
  BotsWriteFailureReason,
  BotsWriteResult,
} from '@canopy/app-core';
import type { BotGlyph } from '@canopy/protocol/bot-glyph';
import {
  BOT_NAME_MAX_LENGTH,
  type BotRecord,
} from '@canopy/protocol/canopy-core/core';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import {
  ORCHESTRATOR_LABEL,
  botNameTaken,
  orchestratorDisplayName,
} from '@canopy/protocol/ui-labels';
import {
  botPinsAfter,
  editBotPins,
  type BotPinEdit,
} from './bot-settings-form';

/** Why the name typed can't be saved; the save sends nothing then. */
export type DefaultBotNameError = 'too_long' | 'taken' | null;

/**
 * The Orchestrator's avatar (CAN-10020) and name (CAN-10062) in its
 * settings: the default Bot's glyph and display name, edited like a custom
 * Bot's, and, with Bots on, its pinned projects (CAN-10646 S-C): the
 * projects it focuses on, never a limit on where it works. Its description
 * is never sent, so the request changes only what the person changed here,
 * at the revision the dialog shows.
 * "Orchestrator" stays a name it answers to whatever it is called; an empty
 * name, or Reset, saves no custom name. Absent the host's edit route, or
 * with Bots off or the registry read-only, there is nothing to edit.
 */
export interface DefaultBotIdentityControls {
  /** The host can save the default Bot's avatar and name. */
  readonly editable: boolean;
  /** The avatar shown: the person's pick, else the saved one. */
  readonly glyph: BotGlyph;
  /** The name in the field: the person's typing, else the saved name. */
  readonly name: string;
  readonly nameError: DefaultBotNameError;
  /** The saved name is a custom one, so Reset has something to undo. */
  readonly canResetName: boolean;
  /** Project ids it is pinned to: the saved pins with the person's picks. */
  readonly pins: readonly string[];
  /** The picks differ from the saved avatar, name or pins. */
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly failure: BotsWriteFailureReason | null;
  readonly setGlyph: (glyph: BotGlyph) => void;
  readonly setName: (name: string) => void;
  /** Puts "Orchestrator" back in the field; Save stores it. */
  readonly resetName: () => void;
  /** `picked` of the project ids the picker `offered`; other pins stay. */
  readonly setPins: (
    picked: readonly string[],
    offered: readonly string[],
  ) => void;
  /**
   * Saves the picked avatar, name and pins. Resolves true when nothing was left
   * to save or the save landed, false when it was refused or the name
   * can't be saved.
   */
  readonly save: () => Promise<boolean>;
}

const DEFAULT_GLYPH: BotGlyph = { kind: 'default' };
const NO_PIN_EDIT: BotPinEdit = new Map();

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function findDefaultBot(snapshot: BotsSnapshot): BotRecord | null {
  if (snapshot.status !== 'ready') return null;
  return (
    snapshot.bots.find(
      (bot) =>
        bot.botId === APP_ADVISOR_BOT_ID &&
        bot.kind === 'default' &&
        bot.deletedAt === null,
    ) ?? null
  );
}

/** The name a typed value saves as: blank is no custom name. */
function savedNameFor(typed: string): string {
  return orchestratorDisplayName(typed);
}

function randomKey(): string {
  return globalThis.crypto.randomUUID();
}

export function useDefaultBotIdentity(
  bots: BotsClient | undefined,
  snapshot: BotsSnapshot,
  options?: { readonly newKey?: () => string },
): DefaultBotIdentityControls {
  const listed = findDefaultBot(snapshot);
  // The record this dialog's Save returned, until the read catches up, so
  // the earlier avatar and name don't show again meanwhile.
  const [saved, setSaved] = useState<BotRecord | null>(null);
  const bot =
    listed !== null && saved !== null && saved.revision > listed.revision
      ? saved
      : listed;
  const editBot = bots?.editBot;
  const editable =
    bot !== null &&
    snapshot.status === 'ready' &&
    snapshot.writable &&
    editBot !== undefined;
  // Until the person picks or types, the field follows the saved value.
  const [picked, setPicked] = useState<BotGlyph | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  // Pin changes over the saved pins, as a custom Bot's settings hold them, so
  // a pin the picker doesn't offer (another context's project) stays.
  const [pinEdit, setPinEdit] = useState<BotPinEdit>(NO_PIN_EDIT);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<BotsWriteFailureReason | null>(null);
  const mounted = useRef(true);
  const busy = useRef(false);
  const newKey = options?.newKey ?? randomKey;

  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  const savedName = orchestratorDisplayName(bot?.name);
  const nextName = typed === null ? savedName : savedNameFor(typed);
  // Only what this host can save counts as a change: with Bots turned off
  // meanwhile, the rest of the settings still save.
  const glyphDirty =
    editable &&
    bot !== null &&
    picked !== null &&
    JSON.stringify(picked) !== JSON.stringify(bot.glyph);
  const nameDirty = editable && typed !== null && nextName !== savedName;
  const savedPins = bot?.pins.map((pin) => pin.projectId) ?? [];
  const pins = bot === null ? savedPins : botPinsAfter(bot, pinEdit);
  const pinsDirty = editable && !sameIds(pins, savedPins);
  const dirty = glyphDirty || nameDirty || pinsDirty;
  const nameError: DefaultBotNameError = !nameDirty
    ? null
    : nextName.length > BOT_NAME_MAX_LENGTH
      ? 'too_long'
      : snapshot.status === 'ready' &&
          botNameTaken(nextName, APP_ADVISOR_BOT_ID, snapshot.bots)
        ? 'taken'
        : null;

  const save = useCallback(async (): Promise<boolean> => {
    if (busy.current) return false;
    if (!dirty || bot === null) return true;
    if (!editable || editBot === undefined || nameError !== null) return false;
    // Never the description: the default Bot's is fixed (D3).
    const request = {
      botId: bot.botId,
      expectedRevision: bot.revision,
      idempotencyKey: newKey(),
      ...(glyphDirty && picked !== null ? { glyph: picked } : {}),
      ...(nameDirty ? { name: nextName } : {}),
      ...(pinsDirty ? { pins: [...pins] } : {}),
    };
    busy.current = true;
    setSaving(true);
    setFailure(null);
    // A host whose route throws reads as an unknown outcome, not a lock.
    const result = await editBot(request).catch(
      (): BotsWriteResult => ({ ok: false, reason: 'offline' }),
    );
    busy.current = false;
    if (!mounted.current) return result.ok;
    setSaving(false);
    if (!result.ok) {
      setFailure(result.reason);
      return false;
    }
    // The saved Bot is the new baseline; the fields follow it again.
    setSaved(result.bot);
    setPicked(null);
    setTyped(null);
    setPinEdit(NO_PIN_EDIT);
    return true;
  }, [
    bot,
    dirty,
    editBot,
    editable,
    glyphDirty,
    nameDirty,
    nameError,
    newKey,
    nextName,
    picked,
    pins,
    pinsDirty,
  ]);

  const editing = (): boolean => editable && !busy.current;
  return {
    editable,
    glyph: picked ?? bot?.glyph ?? DEFAULT_GLYPH,
    name: typed ?? savedName,
    nameError,
    canResetName: savedName !== ORCHESTRATOR_LABEL,
    pins,
    dirty,
    saving,
    // A reply lost after the write landed reads as saved once the Bot does.
    failure: dirty ? failure : null,
    setGlyph: (glyph): void => {
      if (!editing()) return;
      setPicked(glyph);
      setFailure(null);
    },
    setName: (name): void => {
      if (!editing()) return;
      setTyped(name);
      setFailure(null);
    },
    resetName: (): void => {
      if (!editing()) return;
      setTyped(ORCHESTRATOR_LABEL);
      setFailure(null);
    },
    setPins: (picked, offered): void => {
      if (!editing() || bot === null) return;
      setPinEdit((current) => editBotPins(bot, current, picked, offered));
      setFailure(null);
    },
    save,
  };
}
