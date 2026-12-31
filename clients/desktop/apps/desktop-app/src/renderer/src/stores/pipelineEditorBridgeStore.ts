import { create } from 'zustand';
import type {
  PipelineEditorOpenLocator,
  PipelineEditorRow,
} from '@canopy/desktop-shared/types';
import type {
  Pipeline,
  PipelineInfo,
} from '@canopy/execution-engine/types/pipeline';
import type { UsePipelineEditorReturn } from '@/hooks/usePipelineEditor';

export interface PipelineEditorControllerTarget {
  pipelineId: string | null;
  draftKey?: string;
  cwd?: string;
  pipelineFilePath?: string;
  sharedRemoteId?: string;
}

export interface PipelineEditorControllerAdapter {
  getTarget: () => PipelineEditorControllerTarget;
  getWorkflowScopeId?: () => string | undefined;
  getEditor: () => UsePipelineEditorReturn;
  isRawMode: () => boolean;
  getRawYamlText: () => string;
  getRawYamlEditRevision: () => number;
  getRawYamlError: () => string | null;
  isRawYamlDirty: () => boolean;
  setRawYamlText: (text: string) => void;
  clearRawYamlError: () => void;
  resetRawYamlBaseline: (text: string) => void;
  applyRawYaml: () => boolean;
  adoptSaved: (
    savedPipeline: Pipeline,
    info: PipelineInfo,
    shown?: Pipeline,
    rawAdopted?: boolean,
  ) => void;
}

export interface PipelineEditorPageController {
  openEditor: (
    locator: PipelineEditorOpenLocator,
  ) => Promise<PipelineEditorControllerTarget | null>;
  openNewDraft: () => Promise<PipelineEditorControllerTarget | null>;
  goToList: () => Promise<boolean>;
  getPipelineRows: () => PipelineEditorRow[];
}

export interface PipelineEditorBridgeState {
  editorController: PipelineEditorControllerAdapter | null;
  pageController: PipelineEditorPageController | null;

  registerEditorController: (adapter: PipelineEditorControllerAdapter) => void;
  unregisterEditorController: (
    adapter?: PipelineEditorControllerAdapter,
  ) => void;
  registerPageController: (controller: PipelineEditorPageController) => void;
  unregisterPageController: (controller?: PipelineEditorPageController) => void;
}

export const usePipelineEditorBridgeStore = create<PipelineEditorBridgeState>(
  (set, get) => ({
    editorController: null,
    pageController: null,

    registerEditorController: (adapter): void => {
      set({ editorController: adapter });
    },
    unregisterEditorController: (adapter): void => {
      const current = get().editorController;
      if (current && (!adapter || current === adapter)) {
        set({ editorController: null });
      }
    },
    registerPageController: (controller): void => {
      set({ pageController: controller });
    },
    unregisterPageController: (controller): void => {
      const current = get().pageController;
      if (current && (!controller || current === controller)) {
        set({ pageController: null });
      }
    },
  }),
);
