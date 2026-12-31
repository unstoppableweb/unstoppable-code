'use client';

import {
  createContext,
  useContext,
  useMemo,
  type JSX,
  type ReactNode,
} from 'react';

export interface MermaidClipboardImage {
  readonly png: Promise<Blob>;
  readonly html: Promise<Blob>;
}

export type MermaidImageClipboard =
  | {
      readonly status: 'available';
      readonly write: (
        image: MermaidClipboardImage,
        ownerDocument: Document,
      ) => Promise<void>;
    }
  | { readonly status: 'unavailable'; readonly reason: string };

export type MermaidExportFormat = 'png' | 'svg';

export interface MermaidSiblingSaveRequest {
  readonly filename: string;
  readonly format: MermaidExportFormat;
  readonly body: Blob;
}

export type MermaidSiblingSaveResult =
  | {
      readonly status: 'saved';
      readonly filename: string;
      readonly open: () => void;
    }
  | { readonly status: 'conflict' };

export type MermaidSaveDestination =
  | {
      readonly kind: 'download';
      readonly documentId?: string;
      readonly documentName?: string;
    }
  | {
      readonly kind: 'sibling';
      readonly documentId?: string;
      readonly documentName: string;
      readonly formats: Readonly<Record<MermaidExportFormat, boolean>>;
      readonly save: (
        request: MermaidSiblingSaveRequest,
      ) => Promise<MermaidSiblingSaveResult>;
    };

export interface MermaidExportToast {
  readonly tone: 'success' | 'error';
  readonly message: string;
  readonly action?: { readonly label: string; readonly run: () => void };
  readonly blockMessageFromReplay?: boolean;
}

export type MermaidExportNotify = (toast: MermaidExportToast) => void;

export interface MermaidExportServices {
  readonly clipboard: MermaidImageClipboard;
  readonly destination: MermaidSaveDestination;
  readonly notify?: MermaidExportNotify;
}

export const MERMAID_IMAGE_CLIPBOARD_UNAVAILABLE =
  'Copying images isn’t available here.';

const DEFAULT_SERVICES: MermaidExportServices = {
  clipboard: {
    status: 'unavailable',
    reason: MERMAID_IMAGE_CLIPBOARD_UNAVAILABLE,
  },
  destination: { kind: 'download' },
};

const MermaidExportContext =
  createContext<MermaidExportServices>(DEFAULT_SERVICES);

export function MermaidExportProvider({
  clipboard,
  destination,
  notify,
  children,
}: {
  readonly clipboard?: MermaidImageClipboard;
  readonly destination?: MermaidSaveDestination;
  readonly notify?: MermaidExportNotify;
  readonly children: ReactNode;
}): JSX.Element {
  const inherited = useContext(MermaidExportContext);
  const resolvedClipboard = clipboard ?? inherited.clipboard;
  const resolvedDestination = destination ?? inherited.destination;
  const resolvedNotify = notify ?? inherited.notify;
  const value = useMemo(
    (): MermaidExportServices => ({
      clipboard: resolvedClipboard,
      destination: resolvedDestination,
      ...(resolvedNotify ? { notify: resolvedNotify } : {}),
    }),
    [resolvedClipboard, resolvedDestination, resolvedNotify],
  );
  return (
    <MermaidExportContext.Provider value={value}>
      {children}
    </MermaidExportContext.Provider>
  );
}

export function useMermaidExport(): MermaidExportServices {
  return useContext(MermaidExportContext);
}
