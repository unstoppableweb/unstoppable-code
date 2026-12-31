import { v1Route } from '@/lib/observability/api-route';
import { handleTelegramLinkStart } from '@/lib/telegram/settings-routes';

export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'settings/telegram-links/starts',
  handleTelegramLinkStart,
);
