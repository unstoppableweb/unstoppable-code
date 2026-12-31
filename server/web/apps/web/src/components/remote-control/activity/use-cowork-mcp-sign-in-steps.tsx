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

export function coworkMcpStartNeedsEndpoint(
  model: CoworkMcpServersModel,
  item: CoworkMcpServerItem,
): boolean {
  return startNeedsStep(model, item, true);
}

export interface CoworkMcpSignInStepsOptions {
  readonly inlineCredentials?: boolean;
}

export interface CoworkMcpSignInSteps {
  readonly begin: (
    item: CoworkMcpServerItem,
    mode: Extract<CoworkMcpSignInStepMode, 'turn_on' | 'reconnect'>,
  ) => void;
  readonly open: (
    item: CoworkMcpServerItem,
    mode: CoworkMcpSignInStepMode,
  ) => void;
  readonly element: JSX.Element | null;
}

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
