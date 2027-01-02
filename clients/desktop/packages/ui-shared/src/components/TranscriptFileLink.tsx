import { useId, type JSX, type MouseEventHandler, type ReactNode } from 'react';
import { CodeBracketsIcon, DocumentIcon } from '../icons/AppIcons';
import {
  parseFileLinkLineSuffix,
  type FileLinkLineLocation,
} from '../lib/file-link-line-suffix';
import { ControlButton } from '../primitives/Button';
import { ControlLabel } from '../primitives/FormField';
import { Tooltip } from '../primitives/Tooltip';

const SOURCE_FILE =
  /\.(?:[cm]?[jt]sx?|html?|css|scss|less|vue|svelte|py|rb|php|go|rs|java|kt|swift|dart|c|cc|cpp|h|hpp|cs|sh|bash|zsh|ps1|sql|lua|xml|json|ya?ml|toml)$/i;

interface TranscriptFileLinkProps {
  readonly href: string;
  readonly location: FileLinkLineLocation | null;
  readonly opening: boolean;
  readonly onClick: MouseEventHandler<HTMLButtonElement>;
  readonly dataTestId?: string;
  readonly children: ReactNode;
}

export function TranscriptFileLink({
  href,
  location,
  opening,
  onClick,
  dataTestId,
  children,
}: TranscriptFileLinkProps): JSX.Element {
  const buttonId = useId();
  const labelId = buttonId + '-label';
  const path = location ? parseFileLinkLineSuffix(href).href : href;
  const Icon = SOURCE_FILE.test(path.replace(/[?#].*$/, ''))
    ? CodeBracketsIcon
    : DocumentIcon;
  return (
    <Tooltip
      label={href}
      delay="long"
      inline
      contentClassName="max-w-96 break-all"
      replayBlock
    >
      <span className="canopy-transcript-file-link">
        <ControlButton
          id={buttonId}
          aria-labelledby={labelId}
          presentation="transcript-file-open"
          data-testid={dataTestId}
          data-file-link-state={opening ? 'opening' : 'idle'}
          data-file-link-line={
            location === null
              ? undefined
              : location.lineEnd === undefined
                ? String(location.line)
                : `${location.line}-${location.lineEnd}`
          }
          aria-busy={opening || undefined}
          disabled={opening}
          onClick={onClick}
        >
          <Icon size="sm" aria-hidden="true" />
        </ControlButton>
        <ControlLabel
          id={labelId}
          htmlFor={buttonId}
          appearance="inline"
          aria-hidden
        >
          {children}
        </ControlLabel>
      </span>
    </Tooltip>
  );
}
