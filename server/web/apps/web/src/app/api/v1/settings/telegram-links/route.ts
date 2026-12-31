import { v1Route } from '@/lib/observability/api-route';
import { handleTelegramLinksRead } from '@/lib/telegram/settings-routes';

export const dynamic = 'force-dynamic';

export const GET = v1Route('settings/telegram-links', handleTelegramLinksRead);
