export function isReplayableAppAdvisorResponse(response: {
  ok: boolean;
  error?: { retryable?: boolean };
}): boolean {
  return response.ok || response.error?.retryable !== true;
}

export const PIPELINE_ASSISTANT_CREATION_UNCONFIRMED_MESSAGE =
  'The new chat may still be created. Check the Pipeline Assistant tabs before creating another one.';
