'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BotsClient,
  BotsNewBotRequest,
  BotsSnapshot,
  BotsWriteFailureReason,
} from '@canopy/app-core';
import type { BotStarterTemplateId } from '@canopy/app-core/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  applyNewBotTemplate,
  isNewBotDraftValid,
  newBotDraft,
  newBotInstructions,
  newBotRequest,
  validateNewBotDraft,
  type NewBotDraft,
  type NewBotValidation,
} from './new-bot-form';

/**
 * `editing`: the form; `creating`: the create is in flight;
 * `instructions_not_saved`: the Bot exists but the person's instructions
 * were not written, and Try again saves them.
 */
export type NewBotDialogPhase =
  | 'editing'
  | 'creating'
  | 'instructions_not_saved';

export interface NewBotDialogView {
  readonly draft: NewBotDraft;
  /** What the instructions field shows. */
  readonly instructions: string;
  readonly validation: NewBotValidation;
  /** Field errors show after the first Create, not while typing a new form. */
  readonly showValidation: boolean;
  readonly phase: NewBotDialogPhase;
  /** Why the last Create failed, until the next one. */
  readonly failure: BotsWriteFailureReason | null;
  /**
   * The last Create's outcome is unknown: the fields are locked and Create
   * replays the same request, so it can never make a second Bot.
   */
  readonly locked: boolean;
}

export interface NewBotDialogControls {
  /** Whether this host offers New Bot now (route present, Bots on, writable). */
  readonly available: boolean;
  /** Null while the dialog is closed. */
  readonly view: NewBotDialogView | null;
  readonly open: (templateId?: BotStarterTemplateId | null) => void;
  readonly close: () => void;
  readonly setName: (name: string) => void;
  readonly setDescription: (description: string) => void;
  readonly setGlyph: (glyph: NewBotDraft['glyph']) => void;
  readonly setPins: (pins: readonly string[]) => void;
  readonly setInstructions: (instructions: string) => void;
  readonly applyTemplate: (templateId: BotStarterTemplateId | null) => void;
  readonly submit: () => void;
}

export interface NewBotDialogOptions {
  /** The Bot was created (its instructions saved, or the dialog closed). */
  readonly onCreated?: (bot: BotRecord) => void;
  /** Idempotency keys; tests pass their own. */
  readonly newKey?: () => string;
}

interface DialogState {
  readonly draft: NewBotDraft;
  readonly showValidation: boolean;
  readonly phase: NewBotDialogPhase;
  readonly failure: BotsWriteFailureReason | null;
  readonly locked: boolean;
}

const NO_ERRORS: NewBotValidation = {
  name: null,
  description: null,
  instructions: null,
};

function randomKey(): string {
  return globalThis.crypto.randomUUID();
}

/**
 * The New Bot dialog (BOTS-26) over the host's `BotsClient.newBot`. One
 * create at a time. Each Create sends one idempotency key: a replay after an
 * unknown outcome (`offline`) or after instructions that were not saved
 * keeps it, so the registry returns the Bot already created; a definite
 * refusal (a taken name) makes a new key for the corrected form. Never
 * writes locally.
 */
export function useNewBotDialog(
  bots: BotsClient | undefined,
  snapshot: BotsSnapshot,
  options?: NewBotDialogOptions,
): NewBotDialogControls {
  const [state, setState] = useState<DialogState | null>(null);
  const newBot = bots?.newBot;
  const available =
    newBot !== undefined && snapshot.status === 'ready' && snapshot.writable;
  const listed = snapshot.status === 'ready' ? snapshot.bots : null;
  const request = useRef<BotsNewBotRequest | null>(null);
  const created = useRef<BotRecord | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const onCreated = useRef(options?.onCreated);
  onCreated.current = options?.onCreated;
  const newKey = options?.newKey ?? randomKey;

  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  const reset = useCallback((): void => {
    request.current = null;
    created.current = null;
  }, []);

  const open = useCallback(
    (templateId: BotStarterTemplateId | null = null): void => {
      if (inFlight.current) return;
      reset();
      setState({
        draft: newBotDraft(templateId),
        showValidation: false,
        phase: 'editing',
        failure: null,
        locked: false,
      });
    },
    [reset],
  );

  const close = useCallback((): void => {
    if (inFlight.current) return;
    const bot = created.current;
    reset();
    setState(null);
    if (bot !== null) onCreated.current?.(bot);
  }, [reset]);

  const edit = useCallback(
    (change: (draft: NewBotDraft) => NewBotDraft): void => {
      setState((current) =>
        current === null || current.phase !== 'editing' || current.locked
          ? current
          : { ...current, draft: change(current.draft) },
      );
    },
    [],
  );

  const submit = useCallback((): void => {
    if (state === null || inFlight.current || newBot === undefined) return;
    let next = request.current;
    if (next === null) {
      const validation = validateNewBotDraft(state.draft, listed ?? []);
      if (!isNewBotDraftValid(validation)) {
        setState({ ...state, showValidation: true, failure: null });
        return;
      }
      next = newBotRequest(state.draft, newKey());
    }
    const sent = next;
    request.current = sent;
    inFlight.current = true;
    const settledPhase: NewBotDialogPhase =
      state.phase === 'instructions_not_saved'
        ? 'instructions_not_saved'
        : 'editing';
    setState({
      ...state,
      showValidation: true,
      phase: 'creating',
      failure: null,
    });
    void newBot(sent).then((result) => {
      inFlight.current = false;
      if (!mounted.current) return;
      if (!result.ok) {
        // Unknown outcome: keep the request and lock the form, so the
        // replay sends the same key. A definite refusal (a taken name)
        // drops it, and the corrected form gets a new key.
        const unknown = result.reason === 'offline';
        if (!unknown && settledPhase === 'editing') request.current = null;
        setState((current) =>
          current === null
            ? current
            : {
                ...current,
                phase: settledPhase,
                failure: result.reason,
                locked: unknown || settledPhase !== 'editing',
              },
        );
        return;
      }
      created.current = result.bot;
      if (!result.instructionsSaved) {
        setState((current) =>
          current === null
            ? current
            : {
                ...current,
                phase: 'instructions_not_saved',
                failure: null,
                locked: true,
              },
        );
        return;
      }
      reset();
      setState(null);
      onCreated.current?.(result.bot);
    });
  }, [listed, newBot, newKey, reset, state]);

  const view = useMemo((): NewBotDialogView | null => {
    if (state === null) return null;
    return {
      draft: state.draft,
      instructions: newBotInstructions(state.draft),
      // Once a Create is sent, its own Bot would make the name look taken.
      validation:
        state.phase === 'editing' && !state.locked
          ? validateNewBotDraft(state.draft, listed ?? [])
          : NO_ERRORS,
      showValidation: state.showValidation,
      phase: state.phase,
      failure: state.failure,
      locked: state.locked,
    };
  }, [listed, state]);

  return {
    available,
    view,
    open,
    close,
    setName: (name): void => edit((draft) => ({ ...draft, name })),
    setDescription: (description): void =>
      edit((draft) => ({ ...draft, description })),
    setGlyph: (glyph): void => edit((draft) => ({ ...draft, glyph })),
    setPins: (pins): void => edit((draft) => ({ ...draft, pins: [...pins] })),
    setInstructions: (instructions): void =>
      edit((draft) => ({ ...draft, instructions })),
    applyTemplate: (templateId): void =>
      edit((draft) => applyNewBotTemplate(draft, templateId)),
    submit,
  };
}
