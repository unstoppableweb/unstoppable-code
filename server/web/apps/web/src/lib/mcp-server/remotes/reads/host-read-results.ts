import type {
  RemoteControlDirectoryListing,
  RemoteControlFilePreview,
  RemoteControlFileRoot,
  RemoteControlPlanDetail,
} from '@canopy/protocol/remote-control/shell';

/**
 * Results of a computer's file, directory and plan reads. A failure carries
 * an HTTP-style status the remote tools map to a typed tool error.
 */

export type RemoteControlFilePreviewReadResult =
  | { readonly ok: true; readonly preview: RemoteControlFilePreview }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly reason?: 'unsupported_content' | 'directory';
    };

export type RemoteControlFileRootsReadResult =
  | { readonly ok: true; readonly roots: RemoteControlFileRoot[] }
  | { readonly ok: false; readonly status: number; readonly error: string };

export type RemoteControlDirectoryReadResult =
  | { readonly ok: true; readonly listing: RemoteControlDirectoryListing }
  | { readonly ok: false; readonly status: number; readonly error: string };

export type RemoteControlPlanReadResult =
  | { readonly ok: true; readonly plan: RemoteControlPlanDetail }
  | { readonly ok: false; readonly status: number; readonly error: string };
