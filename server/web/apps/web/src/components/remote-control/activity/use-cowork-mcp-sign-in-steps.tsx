'use client';

import { useCallback, useMemo, useState, type JSX } from 'react';
import {
  CoworkMcpSignInStepDialog,
  type CoworkMcpSignInStep,
  type CoworkMcpSignInStepMode,
} from './CoworkMcpSignInStepDialog';
import type {
  CoworkMcpServerItem,
  CoworkMcpServersModel,
} from './use-cowork-mcp-servers';

/**
 * The start is waiting on an endpoint, or, unless the host asks for them on
 * the row itself, an access token or an OAuth app.
 */
function startNeedsInput(
  model: CoworkMcpServersModel,
  item: CoworkMcpServerItem,
  inlineCredentials: boolean,
): boolean {
  const row = model.rowState(item);
  return (
    row !== undefined &&
    (row.needsEndpoint ||
      (!inlineCredentials && (row.needsToken || row.clientSetup !== null)))
  );
}

/** A start that needs something from the user first opens the step. */
function startNeedsStep(
  model: CoworkMcpServersModel,
  item: CoworkMcpServerItem,
  inlineCredentials: boolean,
): boolean {
  return (
    (item.target.endpointChoiceRequired === true &&
      item.target.connectionState !== 'connected') ||
    startNeedsInput(model, item, inlineCredentials)
  );
}

/** The start waits on an endpoint choice, which only the sign-in step asks for. */
export function coworkMcpStartNeedsEndpoint(
  model: CoworkMcpServersModel,
  item: CoworkMcpServerItem,
): boolean {
  return startNeedsStep(model, item, true);
}

export interface CoworkMcpSignInStepsOptions {
  /**
   * The host asks for an access token or OAuth app on the row itself (the
   * New Task strip), so only an endpoint choice opens the step.
   */
  readonly inlineCredentials?: boolean;
}

export interface CoworkMcpSignInSteps {
  /**
   * Turns a server on or reconnects it in one click, or opens the sign-in
   * step first when the start needs an endpoint, a token or an OAuth app.
   */
  readonly begin: (
    item: CoworkMcpServerItem,
    mode: Extract<CoworkMcpSignInStepMode, 'turn_on' | 'reconnect'>,
  ) => void;
  /** Opens the sign-in step, e.g. for Switch account or Change endpoint. */
  readonly open: (
    item: CoworkMcpServerItem,
    mode: CoworkMcpSignInStepMode,
  ) => void;
  /** The open step, for the host to render beside its own surface. */
  readonly element: JSX.Element | null;
}

/**
 * The sign-in step shared by the MCP servers dialog and the MCP Servers card.
 * A start begun from a row opens the step once the broker asks for an
 * endpoint, an access token or the user's OAuth app.
 */
export function useCoworkMcpSignInSteps(
  model: CoworkMcpServersModel,
  { inlineCredentials = false }: CoworkMcpSignInStepsOptions = {},
): CoworkMcpSignInSteps {
  const [step, setStep] = useState<CoworkMcpSignInStep | null>(null);
  const [started, setStarted] = useState<CoworkMcpSignInStep | null>(null);
  const itemsByKey = useMemo(
    () => new Map(model.servers.map((item) => [item.key, item])),
    [model.servers],
  );

  const begin = useCallback<CoworkMcpSignInSteps['begin']>(
    (item, mode): void => {
      const next = { key: item.key, mode };
      if (startNeedsStep(model, item, inlineCredentials)) {
        setStep(next);
        return;
      }
      if (mode === 'turn_on') model.turnOn(item);
      else model.connect(item);
      setStarted(next);
    },
    [inlineCredentials, model],
  );
  const open = useCallback<CoworkMcpSignInSteps['open']>(
    (item, mode): void => setStep({ key: item.key, mode }),
    [],
  );
  const close = useCallback((): void => {
    setStep(null);
    setStarted(null);
  }, []);

  const startedItem =
    started === null ? undefined : itemsByKey.get(started.key);
  const active =
    step ??
    (startedItem !== undefined &&
    startNeedsInput(model, startedItem, inlineCredentials)
      ? started
      : null);
  const activeItem = active === null ? undefined : itemsByKey.get(active.key);
  const element =
    active === null || activeItem === undefined ? null : (
      <CoworkMcpSignInStepDialog
        key={`${active.key}:${active.mode}`}
        model={model}
        item={activeItem}
        mode={active.mode}
        onClose={close}
      />
    );
  return { begin, open, element };
}
