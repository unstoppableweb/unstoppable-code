import { useEffect, useState, type JSX } from 'react';
import { LoadingSpinner } from '../shared/loading/spinners/LoadingSpinner';
import { DialogModal } from '../shared/DialogModal';

interface SourceInfoModalProps<TEntry, TRequest, TInfo> {
  entry: TEntry;
  title: string;
  subtitle: string;
  titleId: string;
  missingRequestMessage: string;
  emptyText: string;
  buildRequest: (entry: TEntry) => TRequest | null;
  loadInfo: (request: TRequest) => Promise<TInfo>;
  renderLayers: (info: TInfo, emptyText: string) => JSX.Element;
  onClose: () => void;
}

export function SourceInfoModal<TEntry, TRequest, TInfo>({
  entry,
  title,
  subtitle,
  titleId,
  missingRequestMessage,
  emptyText,
  buildRequest,
  loadInfo,
  renderLayers,
  onClose,
}: SourceInfoModalProps<TEntry, TRequest, TInfo>): JSX.Element {
  const [info, setInfo] = useState<TInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFetchError(null);

    const request = buildRequest(entry);
    if (!request) {
      setFetchError(missingRequestMessage);
      setLoading(false);
      return;
    }

    void loadInfo(request)
      .then((response) => {
        if (cancelled) return;
        setInfo(response);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setFetchError(
          cause instanceof Error ? cause.message : 'Failed to load source info',
        );
        setLoading(false);
      });

    return (): void => {
      cancelled = true;
    };
  }, [entry, buildRequest, loadInfo, missingRequestMessage]);

  return (
    <DialogModal
      onClose={onClose}
      title={title}
      subtitle={subtitle}
      titleId={titleId}
      maxWidth="md"
    >
      <div className="">
        {loading && (
          <div className="flex justify-center py-4">
            <LoadingSpinner />
          </div>
        )}
        {fetchError && (
          <div className="text-xs fg-destructive-strong">{fetchError}</div>
        )}
        {info && renderLayers(info, emptyText)}
      </div>
    </DialogModal>
  );
}
