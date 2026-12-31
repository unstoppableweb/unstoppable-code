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
