/**
 * What New trigger's Add writes (CAN-10654). Pure: the host reads the saved
 * settings inside the save and plans from them, not from what a render
 * showed.
 *
 * - A source set up: each picked event that is off turns on.
 * - Linear or GitHub not set up: `setUp` (every event on; Linear with the
 *   Bot's default label), then each event not picked turns off. Never
 *   `setUpWith`: the writer applies that only while the Bot's template
 *   suggests exactly those events, and the end state is the same.
 * - Gmail or the webhook not set up: nothing. Their own step sets them up
 *   (Turn on, Create URL), and the webhook needs its URL first.
 *
 * Every change sets a state, so planning again from a newer read is safe.
 */
import {
  BOT_TRIGGER_EVENT_KINDS,
  botTriggerEventChange,
  defaultBotTriggerLabel,
  type BotTriggerChange,
  type BotTriggerSource,
  type BotTriggersShown,
} from '@canopy/protocol/bots/bot-triggers';

export function planBotTriggerAdd(input: {
  readonly saved: BotTriggersShown;
  readonly source: BotTriggerSource;
  /** The picked event kinds; unknown kinds are ignored. */
  readonly picked: readonly string[];
  readonly botName: string;
}): readonly BotTriggerChange[] {
  const { source } = input;
  const kinds: readonly string[] = BOT_TRIGGER_EVENT_KINDS[source];
  const picked = kinds.filter((kind) => input.picked.includes(kind));
  const settings = input.saved[source];
  if (picked.length === 0 || settings === undefined) return [];
  const changes: BotTriggerChange[] = [];
  const set = (kind: string, on: boolean): void => {
    const change = botTriggerEventChange(source, kind, on);
    if (change !== null) changes.push(change);
  };
  if (settings === null) {
    if (source === 'linear')
      changes.push({
        op: 'setUp',
        source,
        label: defaultBotTriggerLabel(input.botName),
      });
    else if (source === 'github') changes.push({ op: 'setUp', source });
    else return [];
    for (const kind of kinds) if (!picked.includes(kind)) set(kind, false);
    return changes;
  }
  const events: Readonly<Record<string, boolean>> = settings.events;
  for (const kind of picked) if (events[kind] !== true) set(kind, true);
  return changes;
}
