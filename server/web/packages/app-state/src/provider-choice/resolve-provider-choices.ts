import {
  resolveCreditsPrompt,
  type CreditsPrompt,
  type CreditsPromptAction,
} from '../billing/credits/resolve-credits-prompt';
import {
  PROVIDER_CHOICE_GROUP_ORDER,
  PROVIDER_SOURCE_ORDER,
  type AnyProviderSourceFacts,
  type CreditsSourceFacts,
  type ProviderChoiceAction,
  type ProviderChoiceGroup,
  type ProviderChoiceInput,
  type ProviderChoiceModel,
  type ProviderChoiceOutcome,
  type ProviderChoicePrimary,
  type ProviderChoiceRow,
  type ProviderChoices,
  type ProviderChoiceTarget,
  type ProviderConnection,
  type ProviderSourceFacts,
  type ProviderSourceId,
} from './types';

const READY: ProviderConnection = { kind: 'ready' };
const NOT_CONNECTED: ProviderConnection = { kind: 'not-connected' };

type UngroupedRow<TModel extends ProviderChoiceModel> = Omit<
  ProviderChoiceRow<TModel>,
  'group'
>;

function targetModel<TModel extends ProviderChoiceModel>(
  target: ProviderChoiceTarget<TModel>,
): TModel | undefined {
  return target.kind === 'set-up' ? undefined : target.model;
}

function sameModel<TModel extends ProviderChoiceModel>(
  target: ProviderChoiceTarget<TModel>,
  route?: TModel,
): ProviderChoiceOutcome<TModel> {
  const model = targetModel(target);
  return {
    kind: 'same-model',
    ...(model !== undefined ? { model } : {}),
    ...(route !== undefined ? { route } : {}),
  };
}

function modelOutcome<TModel extends ProviderChoiceModel>(
  facts: AnyProviderSourceFacts<TModel>,
  target: ProviderChoiceTarget<TModel>,
): ProviderChoiceOutcome<TModel> {
  if (facts.unsupported !== undefined) {
    return { kind: 'unavailable', reason: facts.unsupported };
  }
  if (facts.blockedReason !== undefined) {
    return {
      kind: 'unavailable',
      reason: 'blocked',
      detail: facts.blockedReason,
    };
  }
  if (facts.runsTargetModel || target.kind === 'set-up') {
    return sameModel(target);
  }
  if (target.kind === 'run-model') {
    return { kind: 'unavailable', reason: 'model-not-offered' };
  }
  if (facts.equivalentModel !== undefined) {
    return sameModel(target, facts.equivalentModel);
  }
  return facts.defaultModel !== undefined
    ? { kind: 'switch-model', target: facts.defaultModel }
    : { kind: 'unavailable', reason: 'no-runnable-model' };
}

function currentOutcome<TModel extends ProviderChoiceModel>(
  facts: AnyProviderSourceFacts<TModel>,
  target: ProviderChoiceTarget<TModel>,
): ProviderChoiceOutcome<TModel> {
  return target.kind === 'run-model' && !facts.runsTargetModel
    ? { kind: 'unavailable', reason: 'model-not-offered' }
    : sameModel(target);
}

function isSetUpSource(source: ProviderSourceId): boolean {
  return source === 'gateway' || source === 'ollama';
}

function accountRow<TModel extends ProviderChoiceModel>(
  facts: ProviderSourceFacts<TModel>,
  target: ProviderChoiceTarget<TModel>,
  isCurrent: boolean,
): UngroupedRow<TModel> {
  const { connection } = facts;
  const connectAction: ProviderChoiceAction = isSetUpSource(facts.source)
    ? 'set-up'
    : 'connect';
  if (isCurrent) {
    const outcome = currentOutcome(facts, target);
    const reconnect =
      connection.kind === 'not-connected' &&
      facts.connectable &&
      outcome.kind === 'same-model';
    return {
      source: facts.source,
      isCurrent,
      connection,
      outcome,
      action: reconnect ? connectAction : 'none',
    };
  }
  const outcome = modelOutcome(facts, target);
  const notConnectedYet =
    (isSetUpSource(facts.source) || facts.modelsAfterConnect === true) &&
    connection.kind === 'not-connected' &&
    facts.connectable &&
    outcome.kind === 'unavailable' &&
    outcome.reason === 'no-runnable-model';
  if (outcome.kind === 'unavailable' && !notConnectedYet) {
    return {
      source: facts.source,
      isCurrent,
      connection,
      outcome,
      action: 'none',
    };
  }
  switch (connection.kind) {
    case 'ready':
      return {
        source: facts.source,
        isCurrent,
        connection,
        outcome,
        action: 'use',
      };
    case 'limited':
      return {
        source: facts.source,
        isCurrent,
        connection,
        outcome: {
          kind: 'unavailable',
          reason: 'limited',
          resetsAt: connection.resetsAt,
        },
        action: 'none',
      };
    case 'not-connected': {
      return {
        source: facts.source,
        isCurrent,
        connection,
        outcome,
        action: facts.connectable ? connectAction : 'none',
      };
    }
    case 'checking':
      return {
        source: facts.source,
        isCurrent,
        connection,
        outcome,
        action: 'none',
      };
  }
}

function creditsAction(prompt: CreditsPrompt): ProviderChoiceAction {
  const map: Record<CreditsPromptAction, ProviderChoiceAction> = {
    buy: 'buy',
    'sign-in': 'sign-in-to-buy',
    'check-again': 'check-again',
    'contact-admin': 'ask-admin',
    'reopen-billing': 'none',
    'retry-queued': 'none',
    none: 'none',
  };
  return map[prompt.primary];
}

function creditsRow<TModel extends ProviderChoiceModel>(
  facts: CreditsSourceFacts<TModel>,
  input: ProviderChoiceInput<TModel>,
  isCurrent: boolean,
): UngroupedRow<TModel> {
  const spendable = facts.balance === 'spendable';
  const connection = spendable ? READY : NOT_CONNECTED;
  const creditsPrompt = resolveCreditsPrompt({
    billingEnabled: facts.billingEnabled,
    viewer: facts.viewer,
    owner: facts.owner,
    purchaseMode: facts.purchaseMode,
    pending: facts.pending,
    ...(facts.pendingFeedback !== undefined
      ? { pendingFeedback: facts.pendingFeedback }
      : {}),
    ...(facts.purchaseOnUnknownOwner !== undefined
      ? { purchaseOnUnknownOwner: facts.purchaseOnUnknownOwner }
      : {}),
    condition: input.condition,
  });
  const outcome: ProviderChoiceOutcome<TModel> = isCurrent
    ? currentOutcome(facts, input.target)
    : modelOutcome(facts, input.target);
  if (isCurrent && spendable) {
    return {
      source: 'credits',
      isCurrent,
      connection,
      outcome,
      action: 'none',
      creditsPrompt,
    };
  }
  if (outcome.kind === 'unavailable') {
    return {
      source: 'credits',
      isCurrent,
      connection,
      outcome,
      action: 'none',
      creditsPrompt,
    };
  }
  return {
    source: 'credits',
    isCurrent,
    connection,
    outcome,
    action: spendable ? 'use' : creditsAction(creditsPrompt),
    creditsPrompt,
  };
}

function isUsableNow(row: UngroupedRow<ProviderChoiceModel>): boolean {
  return (
    !row.isCurrent &&
    row.action === 'use' &&
    (row.outcome.kind === 'same-model' || row.outcome.kind === 'switch-model')
  );
}

function rowGroup(row: UngroupedRow<ProviderChoiceModel>): ProviderChoiceGroup {
  if (row.connection.kind === 'checking') return 'unavailable';
  switch (row.action) {
    case 'ask-admin':
      return 'unavailable';
    case 'connect':
    case 'set-up':
    case 'buy':
    case 'sign-in-to-buy':
    case 'check-again':
      return 'needs-setup';
    case 'use':
    case 'none':
      return isUsableNow(row) || isUsableCurrent(row) ? 'ready' : 'unavailable';
  }
}

function isUsableCurrent(row: UngroupedRow<ProviderChoiceModel>): boolean {
  return (
    row.isCurrent &&
    row.connection.kind === 'ready' &&
    row.outcome.kind !== 'unavailable'
  );
}

const OUTCOME_ORDER: readonly ProviderChoiceOutcome['kind'][] = [
  'same-model',
  'switch-model',
  'unavailable',
];

function compareRows(
  a: ProviderChoiceRow<ProviderChoiceModel>,
  b: ProviderChoiceRow<ProviderChoiceModel>,
): number {
  return (
    PROVIDER_CHOICE_GROUP_ORDER.indexOf(a.group) -
      PROVIDER_CHOICE_GROUP_ORDER.indexOf(b.group) ||
    OUTCOME_ORDER.indexOf(a.outcome.kind) -
      OUTCOME_ORDER.indexOf(b.outcome.kind) ||
    PROVIDER_SOURCE_ORDER.indexOf(a.source) -
      PROVIDER_SOURCE_ORDER.indexOf(b.source)
  );
}

function setUpRow<TModel extends ProviderChoiceModel>(
  facts: AnyProviderSourceFacts<TModel>,
  input: ProviderChoiceInput<TModel>,
): UngroupedRow<TModel> {
  if (facts.source === 'credits') {
    const row = creditsRow(facts, input, false);
    return row.action === 'use' ? { ...row, action: 'none' } : row;
  }
  const outcome = modelOutcome(facts, input.target);
  const { connection } = facts;
  const action: ProviderChoiceAction =
    outcome.kind === 'unavailable' ||
    connection.kind !== 'not-connected' ||
    !facts.connectable
      ? 'none'
      : isSetUpSource(facts.source)
        ? 'set-up'
        : 'connect';
  return {
    source: facts.source,
    isCurrent: false,
    connection,
    outcome,
    action,
  };
}

export function resolveProviderChoices<
  TModel extends ProviderChoiceModel = ProviderChoiceModel,
>(input: ProviderChoiceInput<TModel>): ProviderChoices<TModel> {
  if (input.target.kind === 'set-up') {
    const rows = input.sources.map((facts): ProviderChoiceRow<TModel> => {
      const row = setUpRow(facts, input);
      return { ...row, group: rowGroup(row) };
    });
    return {
      rows,
      current: null,
      recommended: null,
      primary: { kind: 'choose-provider' },
    };
  }
  const grouped = input.sources.map((facts): ProviderChoiceRow<TModel> => {
    const isCurrent = facts.source === input.current;
    const row =
      facts.source === 'credits'
        ? creditsRow(facts, input, isCurrent)
        : accountRow(facts, input.target, isCurrent);
    return { ...row, group: rowGroup(row) };
  });
  const current = grouped.find((row) => row.isCurrent) ?? null;
  const listed =
    input.target.kind === 'continue-chat'
      ? grouped.filter((row) => !row.isCurrent || row.action !== 'none')
      : grouped;
  const rows = [...listed].sort(compareRows);
  const recommended =
    rows.find((row) => row.group === 'ready' && row.action === 'use')?.source ??
    null;

  let primary: ProviderChoicePrimary;
  const usable = rows.filter(isUsableNow);
  if (input.target.kind === 'run-model') {
    primary = { kind: 'choose-provider' };
  } else if (usable.length === 1 && recommended !== null) {
    primary = { kind: 'continue-with', source: recommended };
  } else {
    primary =
      input.current === null
        ? { kind: 'choose-provider' }
        : { kind: 'switch-provider' };
  }
  return { rows, current, recommended, primary };
}
