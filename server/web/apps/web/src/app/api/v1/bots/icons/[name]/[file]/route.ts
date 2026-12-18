import { BotIconAvatarSchema } from '@canopy/protocol/bots/bot-trigger-reply';
import { botIconAvatarPng } from '@/lib/bots/bot-icon-avatar';
import { v1Route } from '@/lib/observability/api-route';

interface Context {
  params: Promise<{ name: string; file: string }>;
}

/** One answer for every path that isn't a known pair: nothing echoed. */
function notFound(): Response {
  return new Response('Not found', {
    status: 404,
    headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' },
  });
}

/**
 * A Bot icon's picture, `<name>/<color>.png`, the avatar Linear shows on a
 * Bot's comments (CAN-10458). Public: it reads no session and no account,
 * and serves one picture per icon name and colour token, which never
 * changes, to everyone.
 */
export const GET = v1Route(
  'bots/icons',
  async (_request: Request, { params }: Context) => {
    const { name, file } = await params;
    const icon = BotIconAvatarSchema.safeParse({
      name,
      color: /^(.+)\.png$/.exec(file)?.[1],
    });
    if (!icon.success) return notFound();
    const png = await botIconAvatarPng(icon.data);
    return new Response(new Uint8Array(png), {
      headers: {
        'content-type': 'image/png',
        'cache-control': 'public, max-age=31536000, immutable',
      },
    });
  },
);
