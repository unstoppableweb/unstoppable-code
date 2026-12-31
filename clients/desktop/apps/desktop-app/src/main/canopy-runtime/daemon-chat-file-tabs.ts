import { createFileLookups, type FileLookups } from '@canopy/core-runtime/node';
import type { ChatStateSnapshot } from '@canopy/desktop-shared/types';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import type {
  CanopyCallerDescriptor,
  CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import { absolutePathsForFileRefs } from './core-chat-command-adapter';
import {
  readDataRoots,
  type DataRootSpellings,
} from './daemon-chat-pushed-file-paths';
import { answerTabFields } from './daemon-chat-tab-fields';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import { windowSpelledPath } from './data-root-spelling';
import { getElectronDaemonFilesContext } from './electron-daemon-access';

let fileLookups: FileLookups | undefined;

export async function withWindowFilePaths(
  state: ChatStateSnapshot,
  { tabs }: Pick<CanopyQueryResult<'core.chat.snapshot.get'>, 'tabs'>,
  caller: CanopyCallerDescriptor | undefined,
): Promise<ChatStateSnapshot> {
  if (!isDaemonRoutableCaller(caller)) return state;
  const refs = new Map(
    tabs.items.flatMap(({ chatId, kind, saved }) =>
      kind === 'file' && saved?.file?.fileRef
        ? [[chatId, saved.file.fileRef] as const]
        : [],
    ),
  );
  fileLookups ??= createFileLookups();
  const paths = await absolutePathsForFileRefs(state, refs, fileLookups);
  if (paths.size === 0) return state;
  return {
    ...state,
    tabsFile: {
      ...state.tabsFile,
      tabs: state.tabsFile.tabs.map((tab) => {
        const filePath = paths.get(tab.id);
        return filePath === undefined
          ? tab
          : answerTabFields(tab, { filePath }, ['filePath'], []);
      }),
    },
  };
}

export async function electronDataRootSpellings(): Promise<DataRootSpellings> {
  const { canonicalDataRoot } = await getElectronDaemonFilesContext();
  return { canonical: canonicalDataRoot, display: getCanopyDataDir() };
}

export async function withDisplayedFilePaths(
  state: ChatStateSnapshot,
  readRoots: () => Promise<DataRootSpellings>,
): Promise<ChatStateSnapshot> {
  if (!state.tabsFile.tabs.some(({ filePath }) => filePath)) return state;
  const roots = await readDataRoots(readRoots);
  if (!roots) return state;
  return {
    ...state,
    tabsFile: {
      ...state.tabsFile,
      tabs: state.tabsFile.tabs.map((tab) => {
        if (!tab.filePath) return tab;
        const filePath = windowSpelledPath(
          tab.filePath,
          roots.canonical,
          roots.display,
        );
        return answerTabFields(tab, { filePath }, ['filePath'], []);
      }),
    },
  };
}
