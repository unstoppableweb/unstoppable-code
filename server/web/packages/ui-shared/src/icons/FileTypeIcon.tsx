import { memo, useId, type JSX } from 'react';
import {
  FILE_TYPE_DEFAULT_ICON,
  FILE_TYPE_EXTENSION_LANGUAGE_IDS,
  FILE_TYPE_EXTENSIONS,
  FILE_TYPE_FILE_NAMES,
  FILE_TYPE_ICONS,
  FILE_TYPE_LANGUAGE_IDS,
  FILE_TYPE_LIGHT_ICONS,
  type FileTypeIconDef,
} from './file-type-icons.generated';
import { DEFAULT_ICON_SIZE, ICON_SIZE_PX, type IconSize } from './icon-size';

export function resolveFileTypeIcon(
  filename: string,
  options: { readonly language?: string } = {},
): string {
  const slash = Math.max(filename.lastIndexOf('/'), filename.lastIndexOf('\\'));
  const base = filename.slice(slash + 1).toLowerCase();
  if (base) {
    const exact = FILE_TYPE_FILE_NAMES[base];
    if (exact) return exact;
    for (
      let dot = base.indexOf('.');
      dot !== -1;
      dot = base.indexOf('.', dot + 1)
    ) {
      const extension = base.slice(dot + 1);
      const direct = FILE_TYPE_EXTENSIONS[extension];
      if (direct) return direct;
      const language = FILE_TYPE_EXTENSION_LANGUAGE_IDS[extension];
      const bridged = language ? FILE_TYPE_LANGUAGE_IDS[language] : undefined;
      if (bridged) return bridged;
    }
  }
  const language = options.language?.toLowerCase();
  const hinted = language ? FILE_TYPE_LANGUAGE_IDS[language] : undefined;
  return hinted ?? FILE_TYPE_DEFAULT_ICON;
}

const REFERENCES_ID = /url\(#|href="#/;

function instanceBody(
  def: FileTypeIconDef,
  id: string,
  instance: string,
): string {
  if (!REFERENCES_ID.test(def.body)) return def.body;
  return def.body.split(`fti-${id}-`).join(`fti-${id}-${instance}-`);
}

function iconDef(id: string): FileTypeIconDef | undefined {
  return FILE_TYPE_ICONS[id] ?? FILE_TYPE_ICONS[FILE_TYPE_DEFAULT_ICON];
}

function iconDefId(id: string): string {
  return FILE_TYPE_ICONS[id] ? id : FILE_TYPE_DEFAULT_ICON;
}

export interface FileTypeIconProps {
  readonly filename: string;
  readonly language?: string;
  readonly size?: IconSize;
  readonly exactSize?: boolean;
  readonly className?: string;
  readonly title?: string;
}

export const FileTypeIcon = memo(function FileTypeIcon({
  filename,
  language,
  size = DEFAULT_ICON_SIZE,
  exactSize = false,
  className,
  title,
}: FileTypeIconProps): JSX.Element | null {
  const instance = useId().replace(/[^\w-]/g, '');
  const id = resolveFileTypeIcon(filename, language ? { language } : {});
  const def = iconDef(id);
  if (!def) return null;
  const defId = iconDefId(id);
  const lightId = FILE_TYPE_LIGHT_ICONS[id];
  const light = lightId ? FILE_TYPE_ICONS[lightId] : undefined;
  const px = exactSize ? '100%' : ICON_SIZE_PX[size];
  const svg = (
    icon: FileTypeIconDef,
    iconId: string,
    extra: string,
  ): JSX.Element => (
    <svg
      width={px}
      height={px}
      viewBox={icon.viewBox}
      xmlns="http://www.w3.org/2000/svg"
      className={extra}
      aria-hidden
    >
      <g
        dangerouslySetInnerHTML={{
          __html: instanceBody(icon, iconId, instance),
        }}
      />
    </svg>
  );
  return (
    <span
      role={title === undefined ? undefined : 'img'}
      aria-label={title}
      aria-hidden={title === undefined ? true : undefined}
      className={`${exactSize ? '' : 'inline-flex '}shrink-0 ${className ?? ''}`}
      data-file-type-icon={id}
    >
      {light ? (
        <>
          {svg(light, lightId ?? id, 'block [.dark_&]:hidden')}
          {svg(def, defId, 'hidden [.dark_&]:block')}
        </>
      ) : (
        svg(def, defId, 'block')
      )}
    </span>
  );
});
