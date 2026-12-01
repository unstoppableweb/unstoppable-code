'use client';

// The gate moved into the shared editor package with the composer editor
// (slice 3, PR 2); this re-export keeps the web import path and its test.
export {
  usePendingSlashCommand,
  type PendingSlashCommandGate,
} from '@canopy/ui-rich/editor';
