export type ComposerEffortControl = 'effort' | 'speed-only' | 'none';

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
