import type {
  CreditsPrompt,
  CreditsPromptCondition,
  CreditsPromptState,
} from '../billing/credits/resolve-credits-prompt';

export type ProviderSourceId =
  | 'claude'
  | 'codex'
  | 'cursor'
  | 'copilot'
  | 'antigravity'
  | 'gateway'
  | 'ollama'
  | 'credits';

export const PROVIDER_SOURCE_ORDER: readonly ProviderSourceId[] = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'antigravity',
  'gateway',
  'ollama',
  'credits',
];

export type ProviderAccountSourceId = Exclude<ProviderSourceId, 'credits'>;

export interface ProviderChoiceModel {
  readonly id: string;
  readonly label: string;
}

export type ProviderConnection =
  | { readonly kind: 'ready' }
  | { readonly kind: 'limited'; readonly resetsAt: number | null }
  | { readonly kind: 'not-connected' }
  | { readonly kind: 'checking' };

export type ProviderUnsupportedReason =
  | 'desktop-only'
  | 'cross-harness'
  | 'policy';

interface ProviderSourceFactsBase<TModel extends ProviderChoiceModel> {
  readonly unsupported?: ProviderUnsupportedReason;
  readonly runsTargetModel: boolean;
  readonly equivalentModel?: TModel;
  readonly defaultModel?: TModel;
  readonly blockedReason?: string;
}

export interface ProviderSourceFacts<
  TModel extends ProviderChoiceModel = ProviderChoiceModel,
> extends ProviderSourceFactsBase<TModel> {
  readonly source: ProviderAccountSourceId;
  readonly connection: ProviderConnection;
  readonly connectable: boolean;
  readonly modelsAfterConnect?: boolean;
}

export type CreditsBalanceState = 'spendable' | 'empty' | 'unknown';

export interface CreditsSourceFacts<
  TModel extends ProviderChoiceModel = ProviderChoiceModel,
>
  extends
    ProviderSourceFactsBase<TModel>,
    Omit<CreditsPromptState, 'condition'> {
  readonly source: 'credits';
  readonly balance: CreditsBalanceState;
}

export type AnyProviderSourceFacts<
  TModel extends ProviderChoiceModel = ProviderChoiceModel,
> = ProviderSourceFacts<TModel> | CreditsSourceFacts<TModel>;

export type ProviderChoiceTarget<
  TModel extends ProviderChoiceModel = ProviderChoiceModel,
> =
  | { readonly kind: 'continue-chat'; readonly model?: TModel }
  | { readonly kind: 'run-model'; readonly model: TModel }
  | { readonly kind: 'set-up' };

export interface ProviderChoiceInput<
  TModel extends ProviderChoiceModel = ProviderChoiceModel,
> {
  readonly current: ProviderSourceId | null;
  readonly condition: CreditsPromptCondition;
  readonly target: ProviderChoiceTarget<TModel>;
  readonly sources: readonly AnyProviderSourceFacts<TModel>[];
}

export type ProviderChoiceUnavailableReason =
  | ProviderUnsupportedReason
  | 'model-not-offered'
  | 'no-runnable-model'
  | 'limited'
  | 'blocked';

export type ProviderChoiceOutcome<
  TModel extends ProviderChoiceModel = ProviderChoiceModel,
> =
  | {
      readonly kind: 'same-model';
      readonly model?: TModel;
      readonly route?: TModel;
    }
  | { readonly kind: 'switch-model'; readonly target: TModel }
  | {
      readonly kind: 'unavailable';
      readonly reason: ProviderChoiceUnavailableReason;
      readonly detail?: string;
      readonly resetsAt?: number | null;
    };

export type ProviderChoiceAction =
  | 'use'
  | 'connect'
  | 'set-up'
  | 'buy'
  | 'sign-in-to-buy'
  | 'check-again'
  | 'ask-admin'
  | 'none';

export type ProviderChoiceGroup = 'ready' | 'needs-setup' | 'unavailable';

export const PROVIDER_CHOICE_GROUP_ORDER: readonly ProviderChoiceGroup[] = [
  'ready',
  'needs-setup',
  'unavailable',
];

export interface ProviderChoiceRow<
  TModel extends ProviderChoiceModel = ProviderChoiceModel,
> {
  readonly source: ProviderSourceId;
  readonly isCurrent: boolean;
  readonly connection: ProviderConnection;
  readonly outcome: ProviderChoiceOutcome<TModel>;
  readonly action: ProviderChoiceAction;
  readonly group: ProviderChoiceGroup;
  readonly creditsPrompt?: CreditsPrompt;
}

export type ProviderChoicePrimary =
  | { readonly kind: 'continue-with'; readonly source: ProviderSourceId }
  | { readonly kind: 'switch-provider' }
  | { readonly kind: 'choose-provider' };

export interface ProviderChoices<
  TModel extends ProviderChoiceModel = ProviderChoiceModel,
> {
  readonly rows: readonly ProviderChoiceRow<TModel>[];
  readonly current: ProviderChoiceRow<TModel> | null;
  readonly recommended: ProviderSourceId | null;
  readonly primary: ProviderChoicePrimary;
}
