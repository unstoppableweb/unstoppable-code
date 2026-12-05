import { v1Route } from '@/lib/observability/api-route';
import { handleTelegramLinkStart } from '@/lib/telegram/settings-routes';

export const dynamic = 'force-dynamic';

// `account.telegram.link.start` (CAN-9005): a one-time `t.me` deep link.
export const POST = v1Route(
  'settings/telegram-links/starts',
  handleTelegramLinkStart,
);
