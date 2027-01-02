import type {
  BotDecisionAnswer,
  BotDecisionArtifactFormat,
  BotDecisionView,
} from '@canopy/protocol/canopy-core';

export interface BotDecisionsApi {
  list(): Promise<BotDecisionsListResponse>;
  answer(request: BotDecisionAnswerRequest): Promise<BotDecisionAnswerResponse>;
  readArtifact(
    request: BotDecisionArtifactRequest,
  ): Promise<BotDecisionArtifactResponse>;
}

export type BotDecisionsListResponse =
  | { readonly kind: 'ok'; readonly decisions: readonly BotDecisionView[] }
  | { readonly kind: 'unavailable' };

export interface BotDecisionAnswerRequest {
  readonly botId: string;
  readonly decisionId: string;
  readonly expectedRevision: number;
  readonly answer: BotDecisionAnswer;
}

export type BotDecisionAnswerResponse =
  | {
      readonly kind: 'ok';
      readonly decision: BotDecisionView;
      readonly delivery: 'delivered' | 'pending' | 'undeliverable';
    }
  | {
      readonly kind: 'refused';
      readonly reason:
        | 'revision_conflict'
        | 'decision_not_found'
        | 'not_open'
        | 'invalid_answer';
    }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'outcome_unknown' };

export interface BotDecisionArtifactRequest {
  readonly botId: string;
  readonly decisionId: string;
  readonly path: string;
}

export type BotDecisionArtifactResponse =
  | {
      readonly kind: 'ok';
      readonly format: BotDecisionArtifactFormat;
      readonly content: string;
    }
  | {
      readonly kind: 'unreadable';
      readonly reason: 'not_found' | 'too_large' | 'unsupported';
    }
  | { readonly kind: 'unavailable' };
