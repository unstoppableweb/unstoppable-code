import { useCallback, type JSX } from 'react';
import { ArtifactsGallery } from '@canopy/ui-app/shared-artifacts';
import { postShareToast } from '@/lib/share-toast';
import { useNavigationStore } from '@/stores/navigationStore';
import { PageContent } from '../shared/PageContent';
import { PageTitlebar } from '../shared/PageTitlebar';

/**
 * The desktop Artifacts page (CAN-8018, CAN-8227): the shared gallery of
 * artifacts the person shared and ones shared with them. Desktop has no
 * in-app viewer yet, so opening an artifact hands its link to the system
 * browser through the host port. Reachable only while
 * `canopy-shared-artifacts` is on (the page gate); a signed-out window says
 * why the gallery is empty. Start a chat opens the home composer.
 */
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
