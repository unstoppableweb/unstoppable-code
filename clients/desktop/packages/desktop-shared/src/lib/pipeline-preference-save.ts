export const PIPELINE_PLUGIN_CHOICES_UNCONFIRMED_MESSAGE =
  "Couldn't confirm the workflow's plugin choices were saved because the app's background service stopped answering. Reopen the workflow to check them before saving again.";

export function pluginChoicesSaveFailureMessage(
  result: { readonly success: boolean; readonly error?: unknown },
  fallback: string,
): string {
  return !result.success &&
    result.error === PIPELINE_PLUGIN_CHOICES_UNCONFIRMED_MESSAGE
    ? PIPELINE_PLUGIN_CHOICES_UNCONFIRMED_MESSAGE
    : fallback;
}
