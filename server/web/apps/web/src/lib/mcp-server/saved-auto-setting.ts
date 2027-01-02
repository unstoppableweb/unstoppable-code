import { z } from 'zod';

const savedOnAutoSchema = z.looseObject({
  chat: z.looseObject({ settings: z.looseObject({ auto: z.unknown() }) }),
});

export function withoutSavedAuto(value: unknown): unknown {
  const saved = savedOnAutoSchema.safeParse(value);
  if (!saved.success) return value;
  const { auto: _auto, ...settings } = saved.data.chat.settings;
  void _auto;
  return { ...saved.data, chat: { ...saved.data.chat, settings } };
}
