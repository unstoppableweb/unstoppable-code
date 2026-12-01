-- Desktop-handoff funnel events (CAN-2361): the web "Open in <app>" CTA click
-- and the desktop-side open/save/run-intent counterparts, plus the DESKTOP
-- surface. Additive enum extension only; `share_events` is deliberately NOT in
-- `datastream_publication` (see docs/web-datastream-publication-changes.md),
-- so no paired manual publication migration is required.
ALTER TYPE "ShareEventType" ADD VALUE 'CTA_CLICKED';
ALTER TYPE "ShareEventType" ADD VALUE 'APP_OPENED';
ALTER TYPE "ShareEventType" ADD VALUE 'TRY_NOW';
ALTER TYPE "ShareEventSurface" ADD VALUE 'DESKTOP';
