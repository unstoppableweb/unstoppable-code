import { useCallback, type JSX } from 'react';
import { ArtifactsGallery } from '@canopy/ui-app/shared-artifacts';
import { postShareToast } from '@/lib/share-toast';
import { useNavigationStore } from '@/stores/navigationStore';
import { PageContent } from '../shared/PageContent';
import { PageTitlebar } from '../shared/PageTitlebar';

export function SharedArtifactsPage(): JSX.Element {
  const startChat = useCallback((): void => {
    useNavigationStore.getState().navigate('home');
  }, []);
  return (
    <section
      className="page-scroll-gutter h-full overflow-auto"
      data-testid="page-shared-artifacts"
    >
      <PageTitlebar />
      <PageContent>
        <ArtifactsGallery notify={postShareToast} onStartChat={startChat} />
      </PageContent>
    </section>
  );
}
