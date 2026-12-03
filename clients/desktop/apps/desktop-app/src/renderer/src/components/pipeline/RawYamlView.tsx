import { AttachedNotice, LoadingRegion } from '@canopy/ui-shared/components';
import { type JSX, lazy, Suspense, useId } from 'react';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';

// The file tabs' editor (line numbers, find and replace, YAML highlighting).
// Lazy so Monaco loads only when someone opens the YAML tab.
const MonacoFileEditor = lazy(() =>
  import('../chat/MonacoFileEditor').then((module) => ({
    default: module.MonacoFileEditor,
  })),
);

interface RawYamlViewProps {
  /**
   * What the editor session is editing (its `targetKey`), distinct for each
   * unsaved draft. Keys the remembered scroll position.
   */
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
  // Monaco keys models by path. A per-mount path keeps two open editors of
  // the same workflow from sharing one model; it is never a file on disk.
  const instanceId = useId();
  const modelPath = `canopy-workflow:/${encodeURIComponent(instanceId)}/workflow.yaml`;

  return (
    // Blocked from session replay: the YAML and its parse error.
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
          // Scroll position is remembered per workflow or draft across view
          // switches.
          tabId={`workflow-yaml:${scrollKey}`}
          filePath={modelPath}
          language="yaml"
          value={value}
          onChange={onChange}
          readOnly={readonly}
          // Workflow YAML is serialized with 2-space indents. A shell block
          // indented by 4 must not make Tab insert 4 at the YAML level.
          fixedIndentSize={2}
        />
      </Suspense>
    </div>
  );
}
