import { AttachedNotice, LoadingRegion } from '@canopy/ui-shared/components';
import { type JSX, lazy, Suspense, useId } from 'react';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';

const MonacoFileEditor = lazy(() =>
  import('../chat/MonacoFileEditor').then((module) => ({
    default: module.MonacoFileEditor,
  })),
);

interface RawYamlViewProps {
  scrollKey: string;
  value: string;
  onChange: (value: string) => void;
  error: string | null;
  readonly: boolean;
}

export function RawYamlView({
  scrollKey,
  value,
  onChange,
  error,
  readonly,
}: RawYamlViewProps): JSX.Element {
  const instanceId = useId();
  const modelPath = `canopy-workflow:/${encodeURIComponent(instanceId)}/workflow.yaml`;

  return (
    <div
      data-testid="pipeline-raw-yaml-editor"
      className={`${POSTHOG_REPLAY_BLOCK_CLASS} flex-1 flex flex-col overflow-hidden`}
    >
      {error && (
        <AttachedNotice
          data-testid="pipeline-raw-yaml-error"
          variant="yaml-error"
        >
          {error}
        </AttachedNotice>
      )}
      <Suspense fallback={<LoadingRegion layout="fill" />}>
        <MonacoFileEditor
          tabId={`workflow-yaml:${scrollKey}`}
          filePath={modelPath}
          language="yaml"
          value={value}
          onChange={onChange}
          readOnly={readonly}
          fixedIndentSize={2}
        />
      </Suspense>
    </div>
  );
}
