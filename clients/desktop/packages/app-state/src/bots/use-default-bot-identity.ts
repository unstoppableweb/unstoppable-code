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
  BOT_DESCRIPTION_MAX_LENGTH,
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
  singleLineDescription,
  type BotPinEdit,
} from './bot-settings-form';

export type DefaultBotNameError = 'too_long' | 'taken' | null;

export interface DefaultBotIdentityControls {
  readonly editable: boolean;
  readonly glyph: BotGlyph;
  readonly name: string;
  readonly nameError: DefaultBotNameError;
  readonly canResetName: boolean;
  readonly description: string;
  readonly descriptionTooLong: boolean;
  readonly pins: readonly string[];
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly failure: BotsWriteFailureReason | null;
  readonly setGlyph: (glyph: BotGlyph) => void;
  readonly setName: (name: string) => void;
  readonly resetName: () => void;
  readonly setDescription: (description: string) => void;
  readonly setPins: (
    picked: readonly string[],
    offered: readonly string[],
  ) => void;
  readonly save: () => Promise<boolean>;
  readonly discardChanges: () => void;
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
  const [picked, setPicked] = useState<BotGlyph | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [described, setDescribed] = useState<string | null>(null);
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
  const glyphDirty =
    editable &&
    bot !== null &&
    picked !== null &&
    JSON.stringify(picked) !== JSON.stringify(bot.glyph);
  const nameDirty = editable && typed !== null && nextName !== savedName;
  const savedDescription = bot?.description ?? '';
  const nextDescription =
    described === null ? savedDescription : singleLineDescription(described);
  const descriptionDirty = editable && nextDescription !== savedDescription;
  const descriptionTooLong =
    descriptionDirty && nextDescription.length > BOT_DESCRIPTION_MAX_LENGTH;
  const savedPins = bot?.pins.map((pin) => pin.projectId) ?? [];
  const pins = bot === null ? savedPins : botPinsAfter(bot, pinEdit);
  const pinsDirty = editable && !sameIds(pins, savedPins);
  const dirty = glyphDirty || nameDirty || descriptionDirty || pinsDirty;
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
    if (
      !editable ||
      editBot === undefined ||
      nameError !== null ||
      descriptionTooLong
    )
      return false;
    const request = {
      botId: bot.botId,
      expectedRevision: bot.revision,
      idempotencyKey: newKey(),
      ...(glyphDirty && picked !== null ? { glyph: picked } : {}),
      ...(nameDirty ? { name: nextName } : {}),
      ...(descriptionDirty
        ? { description: nextDescription === '' ? null : nextDescription }
        : {}),
      ...(pinsDirty ? { pins: [...pins] } : {}),
    };
    busy.current = true;
    setSaving(true);
    setFailure(null);
    const result = await editBot(request).catch((): BotsWriteResult => ({
      ok: false,
      reason: 'offline',
    }));
    busy.current = false;
    if (!mounted.current) return result.ok;
    setSaving(false);
    if (!result.ok) {
      setFailure(result.reason);
      return false;
    }
    setSaved(result.bot);
    setPicked(null);
    setTyped(null);
    setDescribed(null);
    setPinEdit(NO_PIN_EDIT);
    return true;
  }, [
    bot,
    descriptionDirty,
    descriptionTooLong,
    dirty,
    editBot,
    editable,
    glyphDirty,
    nameDirty,
    nameError,
    newKey,
    nextDescription,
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
    description: described ?? savedDescription,
    descriptionTooLong,
    pins,
    dirty,
    saving,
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
    setDescription: (description): void => {
      if (!editing()) return;
      setDescribed(description);
      setFailure(null);
    },
    setPins: (picked, offered): void => {
      if (!editing() || bot === null) return;
      setPinEdit((current) => editBotPins(bot, current, picked, offered));
      setFailure(null);
    },
    save,
    discardChanges: (): void => {
      if (busy.current) return;
      setPicked(null);
      setTyped(null);
      setDescribed(null);
      setPinEdit(NO_PIN_EDIT);
      setFailure(null);
    },
  };
}
