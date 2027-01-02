import type {
  AppAdvisorAction,
  AppAdvisorActionError,
  AppAdvisorActionErrorCode,
  AppAdvisorActionRequest,
  AppAdvisorActionResponse,
  AppAdvisorJson,
  AppAdvisorUiStateEnvelope,
} from '@canopy/desktop-shared/types';

export type {
  AppAdvisorAction,
  AppAdvisorActionError,
  AppAdvisorActionErrorCode,
  AppAdvisorActionRequest,
  AppAdvisorActionResponse,
  AppAdvisorJson,
  AppAdvisorUiStateEnvelope,
};

export type AppAdvisorActionOfType<T extends AppAdvisorAction['type']> =
  Extract<AppAdvisorAction, { type: T }>;

export type AppAdvisorActionHandlerResult = {
  ok: boolean;
  result?: AppAdvisorJson;
  error?: AppAdvisorActionError;
};

export type AppAdvisorActionHandler<T extends AppAdvisorAction['type']> = (
  action: AppAdvisorActionOfType<T>,
  request: AppAdvisorActionRequest,
) => Promise<AppAdvisorActionHandlerResult> | AppAdvisorActionHandlerResult;

export function assertNever(value: never): never {
  throw new Error(`Unhandled App Advisor action: ${JSON.stringify(value)}`);
}
