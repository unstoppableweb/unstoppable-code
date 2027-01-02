import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type {
  FileLabelBucket,
  FileLabelMatcher,
} from '@canopy/desktop-shared/types';
import { isValidFileLabelPattern } from '@canopy/desktop-shared/file-labels';
import {
  CloseIcon,
  DragHandleIcon,
  PencilIcon,
  TrashIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { Tooltip } from '@canopy/ui-shared';
import {
  Stack,
  Button,
  DetailMoreMenu,
  FormField,
  DialogModal,
  ToggleSwitch,
  FieldError,
  SettingsAddRow,
  SettingsListItemRow,
} from '@canopy/ui-shared/components';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { useEarlyAccessTitle } from '@/lib/earlyAccessTitles';
import {
  SettingsGroup,
  SettingsRow,
  SettingsSection,
  SettingsTextField,
} from './SettingsLayout';

interface FileLabelsSectionProps {
  labels: FileLabelBucket[];
  saveStatus: 'idle' | 'saving' | 'error';
  onSave: (labels: FileLabelBucket[]) => void;
}

function generateId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

interface MatcherRowProps {
  matcher: FileLabelMatcher;
  onChange: (updated: FileLabelMatcher) => void;
  onDelete: () => void;
}

function MatcherRow({
  matcher,
  onChange,
  onDelete,
}: MatcherRowProps): JSX.Element {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: matcher.id });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : 1,
  };

  const patternValid =
    matcher.builtin || isValidFileLabelPattern(matcher.pattern);
  const stopId = `file-label-matcher-stop-switch-${matcher.id}`;

  return (
    <div
      ref={setNodeRef}
      style={style}
      className="flex flex-col gap-1"
      data-testid={`file-label-matcher-${matcher.id}`}
    >
      <div className="flex min-h-10 items-center gap-2">
        <span
          className="shrink-0 cursor-grab fg-secondary hover:fg-primary active:cursor-grabbing"
          aria-label="Reorder matcher"
          {...attributes}
          {...listeners}
        >
          <DragHandleIcon size="sm" className="shrink-0" />
        </span>
        <ToggleSwitch
          checked={matcher.enabled}
          label={`Enable matcher ${matcher.pattern}`}
          dataTestId={`file-label-matcher-toggle-${matcher.id}`}
          onChange={() => onChange({ ...matcher, enabled: !matcher.enabled })}
        />
        {matcher.builtin ? (
          <code className="min-w-0 flex-1 truncate font-mono text-xs fg-primary">
            {matcher.pattern}
          </code>
        ) : (
          <div className="min-w-0 flex-1">
            <SettingsTextField
              mono
              type="text"
              width="full"
              value={matcher.pattern}
              onChange={(e) =>
                onChange({ ...matcher, pattern: e.target.value })
              }
              placeholder="**/*.test.ts"
              aria-label="Matcher glob pattern"
              aria-invalid={!patternValid}
              data-testid={`file-label-matcher-pattern-${matcher.id}`}
            />
          </div>
        )}
        <Tooltip label="When this matcher matches, stop assigning further labels to the file.">
          <span className="shrink-0">
            <SettingsRow
              htmlFor={stopId}
              label="Don't keep matching"
              control={
                <ToggleSwitch
                  id={stopId}
                  checked={matcher.stopMatching}
                  label={`Don't keep matching after ${matcher.pattern}`}
                  dataTestId={`file-label-matcher-stop-${matcher.id}`}
                  onChange={(next) =>
                    onChange({ ...matcher, stopMatching: next })
                  }
                />
              }
            />
          </span>
        </Tooltip>
        {!matcher.builtin && (
          <Button
            size="compact"
            variant="ghost"
            iconOnly
            onClick={onDelete}
            aria-label={`Remove pattern ${matcher.pattern}`}
            data-testid={`file-label-matcher-delete-${matcher.id}`}
          >
            <CloseIcon size="sm" />
          </Button>
        )}
      </div>
      {!patternValid && (
        <div className="pl-16">
          <FieldError id={`file-label-matcher-error-${matcher.id}`}>
            Enter a valid glob pattern.
          </FieldError>
        </div>
      )}
    </div>
  );
}

interface AddMatcherInputProps {
  bucketId: string;
  onAdd: (pattern: string) => void;
}

function AddMatcherInput({
  bucketId,
  onAdd,
}: AddMatcherInputProps): JSX.Element {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);

  const submit = useCallback((): void => {
    const trimmed = value.trim();
    if (!isValidFileLabelPattern(trimmed)) {
      setError('Enter a valid glob pattern.');
      return;
    }
    onAdd(trimmed);
    setValue('');
    setError(null);
  }, [value, onAdd]);

  return (
    <Stack gap="tight">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <SettingsTextField
            mono
            type="text"
            width="full"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              if (error) setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                submit();
              }
            }}
            placeholder="Add glob matcher…"
            aria-label="New glob matcher"
            data-testid={`file-label-add-matcher-input-${bucketId}`}
          />
        </div>
        <Button
          size="compact"
          variant="secondary"
          onClick={submit}
          disabled={!value.trim()}
          data-testid={`file-label-add-matcher-${bucketId}`}
        >
          Add
        </Button>
      </div>
      {error !== null && (
        <FieldError
          id={`file-label-add-matcher-error-${bucketId}`}
          data-testid={`file-label-add-matcher-error-${bucketId}`}
        >
          {error}
        </FieldError>
      )}
    </Stack>
  );
}

interface LabelRowProps {
  bucket: FileLabelBucket;
  onChange: (updated: FileLabelBucket) => void;
  onEdit: () => void;
  onDelete: () => void;
}

function LabelRow({
  bucket,
  onChange,
  onEdit,
  onDelete,
}: LabelRowProps): JSX.Element {
  const switchId = `file-label-switch-${bucket.id}`;
  const name = bucket.name.trim().length > 0 ? bucket.name : 'Untitled label';
  return (
    <SettingsListItemRow
      label={name}
      htmlFor={switchId}
      dataTestId={`file-label-bucket-${bucket.id}`}
      control={
        <>
          <ToggleSwitch
            id={switchId}
            checked={bucket.enabled}
            label={`Use label ${bucket.name}`}
            dataTestId={`file-label-toggle-${bucket.id}`}
            onChange={() => onChange({ ...bucket, enabled: !bucket.enabled })}
          />
          <DetailMoreMenu
            name={name}
            variant="ghost"
            placement="bottom-right"
            triggerTestId={`file-label-more-${bucket.id}`}
            menuTestId={`file-label-menu-${bucket.id}`}
            items={[
              {
                id: 'edit',
                label: 'Edit',
                icon: <PencilIcon size={16} aria-hidden />,
                testId: `file-label-expand-${bucket.id}`,
                onSelect: onEdit,
              },
              ...(bucket.builtin
                ? []
                : [
                    {
                      id: 'remove',
                      label: 'Remove',
                      icon: <TrashIcon size={16} aria-hidden />,
                      testId: `file-label-delete-${bucket.id}`,
                      onSelect: onDelete,
                      destructive: true,
                    },
                  ]),
            ]}
          />
        </>
      }
    />
  );
}

interface EditedLabel {
  readonly bucket: FileLabelBucket;
  readonly isNew: boolean;
}

interface LabelDialogProps {
  edited: EditedLabel;
  onSave: (bucket: FileLabelBucket) => void;
  onClose: () => void;
}

function LabelDialog({
  edited,
  onSave,
  onClose,
}: LabelDialogProps): JSX.Element {
  const [bucket, setBucket] = useState(edited.bucket);

  const matcherSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const matcherIds = useMemo(
    () => bucket.matchers.map((m) => m.id),
    [bucket.matchers],
  );

  const handleMatcherChange = (updated: FileLabelMatcher): void => {
    setBucket({
      ...bucket,
      matchers: bucket.matchers.map((m) => (m.id === updated.id ? updated : m)),
    });
  };

  const handleMatcherDragEnd = (event: DragEndEvent): void => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = bucket.matchers.findIndex(
      (m) => m.id === String(active.id),
    );
    const newIndex = bucket.matchers.findIndex((m) => m.id === String(over.id));
    if (oldIndex < 0 || newIndex < 0) return;
    setBucket({
      ...bucket,
      matchers: arrayMove(bucket.matchers, oldIndex, newIndex),
    });
  };

  const handleAddMatcher = (pattern: string): void => {
    const matcher: FileLabelMatcher = {
      id: generateId('matcher'),
      pattern,
      enabled: true,
      stopMatching: false,
      builtin: false,
    };
    setBucket({ ...bucket, matchers: [...bucket.matchers, matcher] });
  };

  const nameValid = bucket.name.trim().length > 0;
  const patternsValid = bucket.matchers.every(
    (matcher) => matcher.builtin || isValidFileLabelPattern(matcher.pattern),
  );
  const nameId = `file-label-name-input-${bucket.id}`;
  const stopId = `file-label-stop-switch-${bucket.id}`;

  return (
    <DialogModal
      title={edited.isNew ? 'Add label' : 'Edit label'}
      maxWidth="sm"
      onClose={onClose}
      dataTestId={`file-label-dialog-${bucket.id}`}
      footer={
        <>
          <Button size="compact" onClick={onClose}>
            Cancel
          </Button>
          <Button
            size="compact"
            variant="primary"
            disabled={!nameValid || !patternsValid}
            onClick={(): void => {
              onSave({
                ...bucket,
                name: bucket.name.trim(),
                matchers: bucket.matchers.map((matcher) =>
                  matcher.builtin
                    ? matcher
                    : { ...matcher, pattern: matcher.pattern.trim() },
                ),
              });
              onClose();
            }}
            data-testid={`file-label-save-${bucket.id}`}
          >
            {edited.isNew ? 'Add label' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {!bucket.builtin && (
          <FormField label="Name" id={nameId}>
            <div className="flex w-full min-w-0 flex-col gap-1">
              <SettingsTextField
                id={nameId}
                type="text"
                width="full"
                value={bucket.name}
                onChange={(e) => setBucket({ ...bucket, name: e.target.value })}
                placeholder="Label name"
                aria-invalid={!nameValid}
                data-testid={`file-label-name-${bucket.id}`}
              />
              {!nameValid && (
                <FieldError id={`file-label-name-error-${bucket.id}`}>
                  Enter a label name.
                </FieldError>
              )}
            </div>
          </FormField>
        )}
        <SettingsGroup surface="plain">
          <SettingsRow
            label="Stop further labels"
            description="Matching files get no further labels."
            htmlFor={stopId}
            control={
              <ToggleSwitch
                id={stopId}
                checked={bucket.stopFurtherLabels}
                label={`Stop further labels after ${bucket.name}`}
                dataTestId={`file-label-stop-${bucket.id}`}
                onChange={(next) =>
                  setBucket({ ...bucket, stopFurtherLabels: next })
                }
              />
            }
          />
        </SettingsGroup>
        <FormField label="Patterns">
          <div className="flex w-full min-w-0 flex-col gap-2">
            <DndContext
              sensors={matcherSensors}
              collisionDetection={closestCenter}
              onDragEnd={handleMatcherDragEnd}
            >
              <SortableContext
                items={matcherIds}
                strategy={verticalListSortingStrategy}
              >
                {bucket.matchers.map((matcher) => (
                  <MatcherRow
                    key={matcher.id}
                    matcher={matcher}
                    onChange={handleMatcherChange}
                    onDelete={() =>
                      setBucket({
                        ...bucket,
                        matchers: bucket.matchers.filter(
                          (m) => m.id !== matcher.id,
                        ),
                      })
                    }
                  />
                ))}
              </SortableContext>
            </DndContext>
            <AddMatcherInput bucketId={bucket.id} onAdd={handleAddMatcher} />
          </div>
        </FormField>
      </div>
    </DialogModal>
  );
}

export function FileLabelsSection({
  labels,
  saveStatus,
  onSave,
}: FileLabelsSectionProps): JSX.Element {
  const changedFilesTitle = useEarlyAccessTitle('Changed Files');
  const [localLabels, setLocalLabels] = useState<FileLabelBucket[]>(labels);
  const [edited, setEdited] = useState<EditedLabel | null>(null);
  const lastSavedLabelsRef = useRef<FileLabelBucket[]>(labels);

  useEffect(() => {
    if (labels === lastSavedLabelsRef.current) return;
    lastSavedLabelsRef.current = labels;
    setLocalLabels(labels);
  }, [labels]);

  const update = useCallback(
    (next: FileLabelBucket[]): void => {
      setLocalLabels(next);
      const savedById = new Map(
        lastSavedLabelsRef.current.map((bucket) => [bucket.id, bucket]),
      );
      const persistable = next.map((bucket) => {
        const savedBucket = savedById.get(bucket.id);
        const name =
          bucket.name.trim().length > 0
            ? bucket.name
            : (savedBucket?.name ?? bucket.name);
        const savedMatchersById = new Map(
          savedBucket?.matchers.map((matcher) => [matcher.id, matcher]) ?? [],
        );
        const matchers = bucket.matchers.map((matcher) => {
          if (matcher.builtin || isValidFileLabelPattern(matcher.pattern)) {
            return matcher;
          }
          const savedMatcher = savedMatchersById.get(matcher.id);
          return savedMatcher
            ? { ...matcher, pattern: savedMatcher.pattern }
            : matcher;
        });
        return { ...bucket, name, matchers };
      });
      const valid = persistable.every(
        (bucket) =>
          bucket.name.trim().length > 0 &&
          bucket.matchers.every(
            (matcher) =>
              matcher.builtin || isValidFileLabelPattern(matcher.pattern),
          ),
      );
      if (valid) {
        lastSavedLabelsRef.current = persistable;
        onSave(persistable);
      }
    },
    [onSave],
  );

  const handleChange = useCallback(
    (updated: FileLabelBucket): void => {
      update(localLabels.map((b) => (b.id === updated.id ? updated : b)));
    },
    [localLabels, update],
  );

  const handleDelete = useCallback(
    (id: string): void => {
      update(localLabels.filter((b) => b.id !== id));
    },
    [localLabels, update],
  );

  const handleAdd = useCallback((): void => {
    setEdited({
      isNew: true,
      bucket: {
        id: generateId('label'),
        name: 'New label',
        enabled: true,
        stopFurtherLabels: false,
        builtin: false,
        matchers: [],
      },
    });
  }, []);

  const handleSave = useCallback(
    (saved: FileLabelBucket): void => {
      update(
        localLabels.some((b) => b.id === saved.id)
          ? localLabels.map((b) => (b.id === saved.id ? saved : b))
          : [...localLabels, saved],
      );
    },
    [localLabels, update],
  );

  return (
    <SettingsSection
      title="Labels"
      description={`Labels filter the ${changedFilesTitle} card and the Review Changes view.`}
      dataTestId="settings-files-labels-section"
    >
      <DesktopErrorBanner
        errorSource="settings-files-labels-error"
        className=""
        error={saveStatus === 'error' ? 'Couldn’t save label settings.' : null}
        testId="settings-files-labels-error"
      />
      <SettingsGroup>
        {localLabels.map((bucket) => (
          <LabelRow
            key={bucket.id}
            bucket={bucket}
            onChange={handleChange}
            onEdit={() => setEdited({ bucket, isNew: false })}
            onDelete={() => handleDelete(bucket.id)}
          />
        ))}
        <SettingsAddRow
          label="Add label"
          aria-haspopup="dialog"
          onClick={handleAdd}
          data-testid="file-labels-add-label"
        />
      </SettingsGroup>
      {edited === null ? null : (
        <LabelDialog
          key={edited.bucket.id}
          edited={edited}
          onSave={handleSave}
          onClose={() => setEdited(null)}
        />
      )}
    </SettingsSection>
  );
}
