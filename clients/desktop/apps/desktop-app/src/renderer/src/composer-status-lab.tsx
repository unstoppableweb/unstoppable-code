import './styles/app-styles';
import { createRoot } from 'react-dom/client';
import { CanopyClientProvider } from '@canopy/app-state';
import { CreditsPurchaseProvider } from '@canopy/ui-app/credits';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { brand } from '@/lib/brand';
import { applyBrandDocumentHead } from '@/lib/brandDocumentHead';
import { applyTheme, installBrandDefaultTheme } from '@/lib/theme';
import { ComposerStatusLabPage } from '@/components/dev/ComposerStatusLabPage';
import { seedComposerLabModels } from '@/components/dev/composerLabModels';
import {
  ComposerStatesGallery,
  GALLERY_FILE_CONTENTS,
  GALLERY_FILE_PREVIEWS,
} from '@/components/dev/ComposerStatesGallery';

if (!('plugins' in window)) {
  Object.defineProperty(window, 'plugins', { value: {}, configurable: true });
}
if (!('api' in window)) {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      loadPreferences: (): Promise<{ cursorEnabled: boolean }> =>
        Promise.resolve({ cursorEnabled: false }),
      onPreferencesChanged: (): (() => void) => () => undefined,
      loadCanopyCloudAccount: (): Promise<null> => Promise.resolve(null),
      readFilePreview: ({
        absolutePath,
      }: {
        absolutePath: string;
      }): Promise<object> => {
        const filename = absolutePath.split('/').pop() ?? absolutePath;
        const preview = GALLERY_FILE_PREVIEWS[absolutePath] ?? {
          kind: 'unsupported',
          content: '',
        };
        return Promise.resolve({
          ...preview,
          filename,
          sizeBytes: 1_024,
          truncated: false,
          modifiedAtMs: 0,
        });
      },
      readFileContent: ({
        absolutePath,
      }: {
        absolutePath: string;
      }): Promise<{ kind: 'text'; content: string }> => {
        const content = GALLERY_FILE_CONTENTS[absolutePath];
        return content === undefined
          ? Promise.reject(new Error('Not in the lab'))
          : Promise.resolve({ kind: 'text', content });
      },
    },
  });
}
seedComposerLabModels();

applyBrandDocumentHead(brand);
installBrandDefaultTheme();
const labParams = new URLSearchParams(window.location.search);
applyTheme('default', labParams.get('theme') === 'light' ? 'light' : 'dark');

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Root element not found');
}

createRoot(rootElement).render(
  <CreditsPurchaseProvider client={null}>
    {labParams.get('view') === 'states' ? (
      <CanopyClientProvider client={ipcCanopyClient}>
        <ComposerStatesGallery />
      </CanopyClientProvider>
    ) : (
      <ComposerStatusLabPage />
    )}
  </CreditsPurchaseProvider>,
);
