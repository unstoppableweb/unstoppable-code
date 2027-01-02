export type NavigationPage =
  | 'main'
  | 'overview'
  | 'chat'
  | 'pipelines'
  | 'feed'
  | 'plugins'
  | 'audit'
  | 'usage';

export interface NavigationLocation {
  readonly page: NavigationPage;
  readonly params?: Readonly<Record<string, string>>;
}

export function isNavigationPage(page: string): page is NavigationPage {
  return (
    page === 'main' ||
    page === 'overview' ||
    page === 'chat' ||
    page === 'pipelines' ||
    page === 'feed' ||
    page === 'plugins' ||
    page === 'audit' ||
    page === 'usage'
  );
}

export type NavigationUnsubscribe = () => void;

export interface NavigationController {
  readonly current: NavigationLocation;
  navigate(location: NavigationLocation): void;
  subscribe(
    listener: (location: NavigationLocation) => void,
  ): NavigationUnsubscribe;
}
