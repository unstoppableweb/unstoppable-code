import {
  handleLinearLabelEnsure,
  handleLinearLabelsRead,
} from '@/lib/linear-app/link/http';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

// Bot trigger labels (CAN-10221): `account.linear.labels.read` and
// `account.linear.labels.ensure`, with the workspace's Unstoppable app.
export const GET = v1Route(
  'settings/linear-links/labels',
  handleLinearLabelsRead,
);
export const POST = v1Route(
  'settings/linear-links/labels',
  handleLinearLabelEnsure,
);
