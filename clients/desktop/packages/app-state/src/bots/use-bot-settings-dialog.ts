'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BotsClient,
  BotsDeleteFailureReason,
  BotsSnapshot,
  BotsWriteFailureReason,
} from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  botEditRequest,
  botIdentityDraft,
  botPinsAfter,
  editBotPins,
  isBotIdentityValid,
  validateBotIdentity,
  type BotIdentityDraft,
  type BotIdentityValidation,
  type BotPinEdit,
} from './bot-settings-form';
import { findActiveCustomBot } from './bots-model';

export type BotDeletePhase = 'idle' | 'confirming' | 'deleting';

export interface BotDeleteFailure {
  readonly reason: BotsDeleteFailureReason;
  /** The host's own sentence for a refused delete, when it sent one. */
  readonly message: string | null;
}

/** The person's edits: field values, and pin changes over the Bot's pins. */
interface EditedBotIdentity {
  readonly fields: BotIdentityDraft;
  readonly pins: BotPinEdit;
}

const NO_PIN_EDIT: BotPinEdit = new Map();

/**
 * Bot settings for one custom Bot (BOTS-26): its identity draft, Save and
 * Delete. The draft starts from the Bot as it is now. Save sends only what
 * differs from the Bot's current record at its current revision, so an edit
 * made elsewhere meanwhile is refused rather than overwritten, and a retry
 * after a partial save sends only what is left. Delete stops everything the
 * Bot is doing first and never applies to the default Bot.
 */
export interface BotSettingsDialogControls {
  /**
   * The custom Bot, or null once it is gone, archived or Bots are off. While
   * this dialog's Delete runs, and after it failed until Cancel, it is the
   * Bot the Delete started from, even when the Bot left the active list.
   */
  readonly bot: BotRecord | null;
  /** The host has the person's edit route and the registry is writable. */
  readonly editable: boolean;
  /** The host has the person's delete route and the registry is writable. */
  readonly deletable: boolean;
  readonly draft: BotIdentityDraft | null;
  readonly validation: BotIdentityValidation;
  readonly showValidation: boolean;
  /** The identity draft differs from the Bot. */
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly failure: BotsWriteFailureReason | null;
  readonly setName: (name: string) => void;
  readonly setDescription: (description: string) => void;
  readonly setGlyph: (glyph: BotIdentityDraft['glyph']) => void;
  /** `picked` of the project ids the picker `offered`. Other pins stay. */
  readonly setPins: (
    picked: readonly string[],
    offered: readonly string[],
  ) => void;
  /**
   * Saves the identity changes. Resolves true when nothing was left to save
   * or the save landed, false when it was invalid or refused.
   */
  readonly save: () => Promise<boolean>;
  readonly deletePhase: BotDeletePhase;
  readonly deleteFailure: BotDeleteFailure | null;
  readonly requestDelete: () => void;
  readonly cancelDelete: () => void;
  readonly confirmDelete: () => void;
}

export interface BotSettingsDialogOptions {
  /** After the Bot was deleted. */
  readonly onDeleted?: (bot: BotRecord) => void;
  /** Tests pin the edit keys. */
  readonly newKey?: () => string;
}

const NO_ERRORS: BotIdentityValidation = { name: null, description: null };

function randomKey(): string {
  return globalThis.crypto.randomUUID();
}

export function useBotSettingsDialog(
  bots: BotsClient | undefined,
  snapshot: BotsSnapshot,
  botId: string,
  options?: BotSettingsDialogOptions,
): BotSettingsDialogControls {
  const activeBot = findActiveCustomBot(snapshot, botId);
  const writable = snapshot.status === 'ready' && snapshot.writable;
  const editBot = bots?.editBot;
  const deleteBot = bots?.deleteBot;
  const listed = snapshot.status === 'ready' ? snapshot.bots : null;
  const [edited, setEdited] = useState<EditedBotIdentity | null>(null);
  const [showValidation, setShowValidation] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<BotsWriteFailureReason | null>(null);
  const [deletePhase, setDeletePhase] = useState<BotDeletePhase>('idle');
  // The Bot this dialog's Delete started from. The archive marks the Bot
  // archiving before it stops anything, so the Bot leaves the active list
  // while the delete runs, and stays out of it when a failed delete could
  // not restore it. The dialog keeps showing this record until the delete
  // answers and, after a failure, until Cancel, so the failure is shown and
  // can be retried. Cancel and success let it go.
  const [deleteTarget, setDeleteTarget] = useState<BotRecord | null>(null);
  const bot =
    activeBot ??
    (deletePhase !== 'idle' && deleteTarget?.botId === botId
      ? deleteTarget
      : null);
  const [deleteFailure, setDeleteFailure] = useState<BotDeleteFailure | null>(
    null,
  );
  const editable = bot !== null && writable && editBot !== undefined;
  const deletable = bot !== null && writable && deleteBot !== undefined;
  const mounted = useRef(true);
  const busy = useRef(false);
  const onDeleted = useRef(options?.onDeleted);
  onDeleted.current = options?.onDeleted;
  const newKey = options?.newKey ?? randomKey;

  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  // Until the person edits, the draft follows the Bot as it is now. Its pins
  // always do, with the person's own pin changes on top.
  const draft = useMemo((): BotIdentityDraft | null => {
    if (bot === null) return null;
    if (edited === null) return botIdentityDraft(bot);
    return { ...edited.fields, pins: botPinsAfter(bot, edited.pins) };
  }, [bot, edited]);
  const validation = useMemo(
    (): BotIdentityValidation =>
      bot === null || draft === null
        ? NO_ERRORS
        : validateBotIdentity(bot, draft, listed ?? []),
    [bot, draft, listed],
  );
  const dirty =
    bot !== null && draft !== null && botEditRequest(bot, draft, '-') !== null;

  // Edits and saves apply only to the live Bot, never to the held one.
  const edit = useCallback(
    (change: (current: EditedBotIdentity) => EditedBotIdentity): void => {
      if (activeBot === null || !editable || busy.current || draft === null)
        return;
      setEdited(change({ fields: draft, pins: edited?.pins ?? NO_PIN_EDIT }));
      setFailure(null);
    },
    [activeBot, draft, editable, edited],
  );

  const save = useCallback(async (): Promise<boolean> => {
    if (activeBot === null || bot === null || draft === null || busy.current)
      return false;
    const request = botEditRequest(bot, draft, newKey());
    if (request === null) return true;
    if (editBot === undefined || !editable) return false;
    if (!isBotIdentityValid(validation)) {
      setShowValidation(true);
      return false;
    }
    busy.current = true;
    setSaving(true);
    setFailure(null);
    const result = await editBot(request);
    busy.current = false;
    if (!mounted.current) return result.ok;
    setSaving(false);
    if (!result.ok) {
      setShowValidation(true);
      setFailure(result.reason);
      return false;
    }
    // The saved Bot is the new baseline; the draft follows it again.
    setEdited(null);
    setShowValidation(false);
    return true;
  }, [activeBot, bot, draft, editBot, editable, newKey, validation]);

  const confirmDelete = useCallback((): void => {
    if (bot === null || !deletable || deleteBot === undefined || busy.current)
      return;
    busy.current = true;
    setDeleteTarget(bot);
    setDeletePhase('deleting');
    setDeleteFailure(null);
    const target = bot;
    void deleteBot(target.botId).then((result) => {
      busy.current = false;
      if (!mounted.current) return;
      if (!result.ok) {
        setDeletePhase('confirming');
        setDeleteFailure({ reason: result.reason, message: result.message });
        return;
      }
      setDeletePhase('idle');
      setDeleteTarget(null);
      onDeleted.current?.(result.bot);
    });
  }, [bot, deletable, deleteBot]);

  return {
    bot,
    editable,
    deletable,
    draft,
    validation,
    showValidation,
    dirty,
    saving,
    failure,
    setName: (name) =>
      edit(({ fields, pins }) => ({ fields: { ...fields, name }, pins })),
    setDescription: (description) =>
      edit(({ fields, pins }) => ({
        fields: { ...fields, description },
        pins,
      })),
    setGlyph: (glyph) =>
      edit(({ fields, pins }) => ({ fields: { ...fields, glyph }, pins })),
    setPins: (picked, offered) => {
      if (bot === null) return;
      edit(({ fields, pins }) => ({
        fields,
        pins: editBotPins(bot, pins, picked, offered),
      }));
    },
    save,
    deletePhase,
    deleteFailure,
    requestDelete: (): void => {
      if (!deletable || busy.current) return;
      setDeleteFailure(null);
      setDeletePhase('confirming');
    },
    cancelDelete: (): void => {
      if (busy.current) return;
      setDeleteFailure(null);
      setDeleteTarget(null);
      setDeletePhase('idle');
    },
    confirmDelete,
  };
}
