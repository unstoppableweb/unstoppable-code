declare module '*command-palette/CommandPalette?palette-retry' {
  import type { CommandPalette as SourceCommandPalette } from '@/components/command-palette/CommandPalette';

  export const CommandPalette: typeof SourceCommandPalette;
}

declare module '*file-search-palette/FileSearchPalette?palette-retry' {
  import type { FileSearchPalette as SourceFileSearchPalette } from '@/components/file-search-palette/FileSearchPalette';

  export const FileSearchPalette: typeof SourceFileSearchPalette;
}
