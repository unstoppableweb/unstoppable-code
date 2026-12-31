import { z } from 'zod';

export function urlPreservingText(schema = z.string()): z.ZodString {
  return schema
    .trim()
    .check(z.stringFormat('url', (value) => URL.canParse(value)));
}
