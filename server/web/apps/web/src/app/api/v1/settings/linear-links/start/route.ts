import { handleLinearLinkStart } from '@/lib/linear-app/link/http';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

// `account.linear.link.start` (CAN-10227): Linear's authorize URL, identity
// only, for one of the person's computers.
export const POST = v1Route(
  'settings/linear-links/start',
  handleLinearLinkStart,
);
