/*
 * The outcome a pipeline preference save reports when core-daemon may have
 * written it but main couldn't confirm it (CAN-9910). Main sends this exact
 * message; the renderer shows it instead of its own "wasn't saved" copy, so
 * the user checks what was saved rather than saving again.
 */

/** Main's message for a plugin choices save that may have been written. */
export const PIPELINE_PLUGIN_CHOICES_UNCONFIRMED_MESSAGE =
  "Couldn't confirm the workflow's plugin choices were saved because the app's background service stopped answering. Reopen the workflow to check them before saving again.";

/**
 * The message to show for a failed plugin choices save: main's own message
 * when the save is unconfirmed, otherwise the caller's fallback.
 */
export function pluginChoicesSaveFailureMessage(
  result: { readonly success: boolean; readonly error?: unknown },
  fallback: string,
): string {
  return !result.success &&
    result.error === PIPELINE_PLUGIN_CHOICES_UNCONFIRMED_MESSAGE
    ? PIPELINE_PLUGIN_CHOICES_UNCONFIRMED_MESSAGE
    : fallback;
}
