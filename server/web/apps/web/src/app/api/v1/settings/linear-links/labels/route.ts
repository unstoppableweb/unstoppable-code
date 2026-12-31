import {
  handleLinearLabelEnsure,
  handleLinearLabelsRead,
} from '@/lib/linear-app/link/http';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

export const GET = v1Route(
  'settings/linear-links/labels',
  handleLinearLabelsRead,
);
export const POST = v1Route(
  'settings/linear-links/labels',
  handleLinearLabelEnsure,
);
