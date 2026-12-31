/** Which effort control the composer shows for a chat. */
export type ComposerEffortControl = 'effort' | 'speed-only' | 'none';

/**
 * The effort panel when the chat's model lists effort levels to pick from
 * (its speed rides in it when the model runs fast mode); the speed-only panel
 * when it lists none but runs fast mode on a computer that isn't this one: a
 * cloud chat (CAN-6322) or another computer's (CAN-8142); otherwise no
 * control. A model with a single level leaves no effort to pick, but keeps
 * its speed toggle wherever it runs, as it had in the effort panel.
 */
export function composerEffortControl(input: {
  readonly effortVisible: boolean;
  readonly supportsFastMode: boolean;
  readonly runsElsewhere: boolean;
  readonly singleLevel?: boolean;
}): ComposerEffortControl {
  if (input.effortVisible) return 'effort';
  return input.supportsFastMode &&
    (input.runsElsewhere || input.singleLevel === true)
    ? 'speed-only'
    : 'none';
}
