import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from './chat-targets';

export const RETIRED_PLAN_CHAT_MESSAGE =
  'This plan chat is no longer available.';

export const RETIRED_CODE_REVIEW_CHAT_COPY = {
  title: 'Code review chats are no longer supported.',
  description: 'Start a new chat instead.',
} as const;

export const RETIRED_CODE_REVIEW_CHAT_MESSAGE =
  `${RETIRED_CODE_REVIEW_CHAT_COPY.title} ${RETIRED_CODE_REVIEW_CHAT_COPY.description}` as const;

export function isRetiredCodeReviewChatScope(projectId: string): boolean {
  return projectId === CODE_REVIEW_CHAT_PROJECT_ID;
}

export function isRetiredPlanChatScope(projectId: string): boolean {
  return projectId === PLAN_EXPLORE_CHAT_PROJECT_ID;
}
