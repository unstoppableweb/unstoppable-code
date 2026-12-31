import { v1Route } from '@/lib/observability/api-route';
import { releaseNotesResponse } from '@/lib/release-notes/read';

export const dynamic = 'force-dynamic';

export const GET = v1Route('release-notes', releaseNotesResponse);

import { releaseNotesWriteResponse } from '@/lib/release-notes/write';
export const POST = v1Route('release-notes-write', releaseNotesWriteResponse);
