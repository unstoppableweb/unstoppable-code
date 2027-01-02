import { WebLinksAddon } from '@xterm/addon-web-links';
import type { Terminal } from '@xterm/xterm';

type LinkHandler = NonNullable<Terminal['options']['linkHandler']>;

interface InstalledHandler {
  previous: Terminal['options']['linkHandler'];
  disposed: boolean;
}

const installedHandlers = new WeakMap<LinkHandler, InstalledHandler>();

export function installTerminalLinks(
  term: Terminal,
  openLink?: (url: string) => void,
): () => void {
  const activate = (url: string): void => {
    const normalized =
      /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(url)
        ? `http://${url}`
        : /^www\.[^\s/?#]+(?:[/?#]|$)/i.test(url)
          ? `https://${url}`
          : url;
    let parsed: URL;
    try {
      parsed = new URL(normalized);
    } catch {
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
    if (openLink) {
      openLink(parsed.href);
    } else {
      window.open(parsed.href, '_blank', 'noopener,noreferrer');
    }
  };

  const previousHandler = term.options.linkHandler;
  const handler: LinkHandler = {
    activate: (_event, url): void => activate(url),
    allowNonHttpProtocols: true,
  };
  const installation: InstalledHandler = {
    previous: previousHandler,
    disposed: false,
  };
  installedHandlers.set(handler, installation);
  term.options.linkHandler = handler;
  const webLinks = new WebLinksAddon((_event, url): void => activate(url));
  term.loadAddon(webLinks);
  return (): void => {
    if (installation.disposed) return;
    installation.disposed = true;
    webLinks.dispose();
    if (term.options.linkHandler !== handler) return;
    let previous = installation.previous;
    while (previous && installedHandlers.get(previous)?.disposed) {
      previous = installedHandlers.get(previous)?.previous;
    }
    term.options.linkHandler = previous;
  };
}
