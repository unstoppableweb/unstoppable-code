import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { Button, Surface } from '@canopy/ui-shared/components';
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
} from 'react';
import { Tooltip } from '@canopy/ui-shared';
import { TextInput } from '@canopy/ui-shared/components';
import { PencilIcon as AppCatalogPencilIcon } from '@canopy/ui-shared/icons/AppIcons';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';

export interface LabelFieldProps {
  label: string | undefined;
  fallback: string;
  onSubmit: (label: string) => void | Promise<void>;
  startInEdit?: boolean;
  onEditConsumed?: () => void;
  placeholder?: string;
}

export function LabelField({
  label,
  fallback,
  onSubmit,
  startInEdit,
  onEditConsumed,
  placeholder,
}: LabelFieldProps): JSX.Element {
  const trimmedLabel = label?.trim() ?? '';
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(trimmedLabel);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<InlineFailure | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const errorId = useId();

  const beginEdit = (): void => {
    setValue(trimmedLabel);
    setError(null);
    setEditing(true);
  };

  useLayoutEffect(() => {
    if (!editing) return;
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [editing]);

  const cancelEdit = (): void => {
    setEditing(false);
    setValue(trimmedLabel);
    setError(null);
  };

  useEffect(() => {
    if (!startInEdit) return;
    beginEdit();
    onEditConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-shot request consume
  }, [startInEdit]);

  const submit = (): void => {
    const next = value.trim();
    if (next === trimmedLabel) {
      cancelEdit();
      return;
    }
    setSaving(true);
    setError(null);
    void (async (): Promise<void> => {
      try {
        await onSubmit(next);
        setEditing(false);
      } catch (cause) {
        const appError = toAppError(resolveClientAppError(cause));
        if (appError)
          setError(inlineFailure(appError, "Couldn't save the label."));
      } finally {
        setSaving(false);
      }
    })();
  };

  return (
    <Surface variant="outline">
      <div className="flex flex-col gap-1 px-3 py-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-3xs font-medium fg-secondary">Label</span>
          {!editing && (
            <Tooltip label={trimmedLabel ? 'Edit label' : 'Set label'}>
              <Button
                variant="ghost"
                size="compact"
                iconOnly
                onClick={beginEdit}
                aria-label={trimmedLabel ? 'Edit label' : 'Set label'}
                data-testid="label-field-edit"
              >
                <AppCatalogPencilIcon size="sm" />
              </Button>
            </Tooltip>
          )}
        </div>
        {editing ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-1.5">
              <TextInput
                ref={inputRef}
                density="compact"
                className="min-w-0 flex-1"
                type="text"
                value={value}
                onChange={(e) => {
                  setValue(e.target.value);
                  setError(null);
                }}
                onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
                  if (e.key === 'Enter') {
                    submit();
                  } else if (e.key === 'Escape') {
                    cancelEdit();
                  }
                }}
                disabled={saving}
                placeholder={placeholder ?? fallback}
                aria-label="Label"
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? errorId : undefined}
                data-testid="label-field-input"
              />
              <Button
                variant="primary"
                size="compact"
                disabled={saving}
                onClick={submit}
                data-testid="label-field-save"
              >
                {saving ? 'Saving…' : 'Save'}
              </Button>
              <Button size="compact" onClick={cancelEdit} disabled={saving}>
                Cancel
              </Button>
            </div>
            <div id={errorId}>
              <DesktopErrorBanner
                errorSource="label-field"
                className=""
                error={error?.error}
                details={error?.details}
                onRetry={submit}
                onDismiss={() => setError(null)}
              />
            </div>
          </div>
        ) : (
          <p
            className={`truncate text-xs ${
              trimmedLabel ? 'fg-primary' : 'fg-secondary'
            }`}
            title={trimmedLabel || fallback}
            data-testid="label-field-display"
          >
            {trimmedLabel || fallback || 'No label set'}
          </p>
        )}
      </div>
    </Surface>
  );
}
