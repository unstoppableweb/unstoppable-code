'use client';

import {
  createContext,
  useContext,
  useMemo,
  type ComponentPropsWithoutRef,
  type JSX,
  type ReactNode,
} from 'react';
import {
  Button,
  Markdown,
  MarkdownImage,
  MarkdownImageUnavailable,
  TRANSCRIPT_PROSE_CLASS,
  type MarkdownOptions,
} from '@canopy/ui-shared/components';

const OpenLinkContext = createContext<((url: string) => void) | null>(null);

function ArtifactMarkdownLink({
  href,
  children,
}: {
  readonly href?: string;
  readonly children?: ReactNode;
}): JSX.Element {
  const openLink = useContext(OpenLinkContext);
  if (href === undefined || href === '' || openLink === null) {
    return <span>{children}</span>;
  }
  return (
    <Button variant="link" type="button" onClick={(): void => openLink(href)}>
      {children}
    </Button>
  );
}

const AllowImageContext = createContext<((url: string) => boolean) | null>(
  null,
);

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function ArtifactMarkdownImage(
  props: ComponentPropsWithoutRef<'img'>,
): JSX.Element {
  const allowImage = useContext(AllowImageContext);
  const { src } = props;
  if (
    typeof src === 'string' &&
    isHttpsUrl(src) &&
    allowImage !== null &&
    allowImage(src)
  ) {
    return <MarkdownImage {...props} />;
  }
  return <MarkdownImageUnavailable alt={props.alt} />;
}

const ARTIFACT_MARKDOWN_OPTIONS: MarkdownOptions = {
  overrides: {
    a: { component: ArtifactMarkdownLink },
    img: { component: ArtifactMarkdownImage },
  },
};

export function MarkdownArtifact({
  text,
  openLink,
  allowImage,
}: {
  readonly text: string;
  readonly openLink: (url: string) => void;
  readonly allowImage?: (url: string) => boolean;
}): JSX.Element {
  const options = useMemo(() => ARTIFACT_MARKDOWN_OPTIONS, []);
  return (
    <OpenLinkContext.Provider value={openLink}>
      <AllowImageContext.Provider value={allowImage ?? null}>
        <div
          className="mx-auto w-full max-w-3xl px-6 py-8"
          data-testid="shared-artifact-markdown"
        >
          <div className={TRANSCRIPT_PROSE_CLASS}>
            <Markdown options={options}>{text}</Markdown>
          </div>
        </div>
      </AllowImageContext.Provider>
    </OpenLinkContext.Provider>
  );
}
