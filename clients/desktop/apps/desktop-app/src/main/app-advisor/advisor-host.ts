import { handFocusWithoutActivating } from '../lib/focus-handoff';

export type AppAdvisorViewPlacement = 'hidden' | 'floating' | 'docked' | 'full';

export type AppAdvisorViewLayout = 'floating' | 'docked' | 'full';

export type AppAdvisorFloatingShowResult =
  | 'shown'
  | 'superseded'
  | 'unavailable';

export interface HostRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface HostSize {
  readonly width: number;
  readonly height: number;
}

export interface HostedView {
  setBounds(bounds: HostRect): void;
  setVisible(visible: boolean): void;
  readonly webContents: {
    focus(): void;
    isFocused(): boolean;
    isDestroyed(): boolean;
  };
}

type HostWindowEvent = 'resize' | 'closed' | 'focus' | 'blur';

export interface HostWindow<View> {
  readonly contentView: {
    addChildView(view: View, index?: number): void;
    removeChildView(view: View): void;
    readonly children: readonly unknown[];
  };
  readonly webContents: { focus(): void };
  getContentBounds(): HostRect;
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  isFocused(): boolean;
  on(event: HostWindowEvent, listener: () => void): unknown;
  removeListener(event: HostWindowEvent, listener: () => void): unknown;
}

export interface AppAdvisorViewHostOptions<View, Window> {
  readonly view: View;
  readonly shell: Window;
  readonly getMainWindow: () => Window | null;
  readonly floatingBounds: (content: HostSize) => HostRect;
  readonly onPlacementChange: () => void;
  readonly whenPainted?: (
    layout: AppAdvisorViewLayout,
    size: HostSize,
  ) => Promise<void>;
}

interface PaintedFrame {
  readonly layout: AppAdvisorViewLayout;
  readonly width: number;
  readonly height: number;
}

export class AppAdvisorViewHost<
  View extends HostedView,
  Window extends HostWindow<View>,
> {
  private placementValue: AppAdvisorViewPlacement = 'hidden';
  private layoutValue: AppAdvisorViewLayout = 'floating';
  private painted: PaintedFrame | null = null;
  private paintingValue = false;
  private generation = 0;
  private hostWindow: Window | null = null;
  private dockRect: HostRect | null = null;
  private dockVisible = true;
  private layer: 'top' | 'bottom' = 'top';
  private readonly fitToHost = (): void => this.fit();
  private readonly onHostFocusChange = (): void =>
    this.options.onPlacementChange();
  private readonly onHostClosed = (): void => {
    this.generation += 1;
    this.paintingValue = false;
    this.detach();
    this.placementValue = 'hidden';
    this.painted = null;
    this.options.onPlacementChange();
  };

  private readonly contents: View['webContents'];

  constructor(
    private readonly options: AppAdvisorViewHostOptions<View, Window>,
  ) {
    this.contents = options.view.webContents;
  }

  get placement(): AppAdvisorViewPlacement {
    return this.placementValue;
  }

  get painting(): boolean {
    return this.paintingValue;
  }

  get layout(): AppAdvisorViewLayout {
    return this.layoutValue;
  }

  park(): boolean {
    const main = this.options.getMainWindow();
    if (!main || main.isDestroyed()) return false;
    this.generation += 1;
    this.attach(main, 'top');
    this.placementValue = 'hidden';
    this.layoutValue = 'floating';
    this.options.view.setVisible(false);
    this.fit();
    return true;
  }

  async showFloating(
    stillWanted: () => boolean,
  ): Promise<AppAdvisorFloatingShowResult> {
    const main = this.options.getMainWindow();
    if (!main || main.isDestroyed()) return 'unavailable';
    this.generation += 1;
    const generation = this.generation;
    this.attach(main, 'top');
    this.placementValue = 'floating';
    this.layoutValue = 'floating';
    const whenPainted = this.options.whenPainted;
    const target = this.floatingRect(main);
    if (
      whenPainted &&
      !this.paintedAt('floating', target) &&
      main.isVisible() &&
      !main.isMinimized()
    ) {
      this.paintingValue = true;
      this.fit();
      this.options.view.setVisible(true);
      this.options.onPlacementChange();
      await whenPainted('floating', {
        width: target.width,
        height: target.height,
      });
      if (generation !== this.generation) return 'superseded';
      if (!stillWanted()) {
        this.hide();
        return 'superseded';
      }
      this.paintingValue = false;
    }
    this.fit();
    this.options.view.setVisible(true);
    this.options.onPlacementChange();
    return 'shown';
  }

  showDocked(): boolean {
    const main = this.options.getMainWindow();
    if (!main || main.isDestroyed()) return false;
    this.generation += 1;
    this.paintingValue = false;
    this.attach(main, 'bottom');
    this.placementValue = 'docked';
    this.layoutValue = 'docked';
    this.fit();
    this.options.onPlacementChange();
    return true;
  }

  setDock(rect: HostRect | null, visible: boolean): void {
    this.dockRect = rect;
    this.dockVisible = visible;
    if (this.placementValue === 'docked') this.fit();
  }

  dockedArea(): {
    readonly window: Window;
    readonly rect: HostRect | null;
    readonly visible: boolean;
  } | null {
    const window = this.hostWindow;
    if (
      this.placementValue !== 'docked' ||
      !window ||
      window.isDestroyed() ||
      window === this.options.shell
    ) {
      return null;
    }
    const rect = this.dockRect;
    return { window, rect, visible: rect !== null && this.dockVisible };
  }

  showFull(): void {
    if (this.options.shell.isDestroyed()) return;
    this.generation += 1;
    this.paintingValue = false;
    this.attach(this.options.shell, 'bottom');
    this.placementValue = 'full';
    this.layoutValue = 'full';
    this.fit();
    this.options.view.setVisible(true);
    this.options.onPlacementChange();
  }

  hide(): void {
    this.generation += 1;
    this.paintingValue = false;
    const wasInMainWindow =
      this.placementValue === 'floating' || this.placementValue === 'docked';
    this.placementValue = 'hidden';
    if (wasInMainWindow) {
      const contents = this.contents;
      const hadFocus = !contents.isDestroyed() && contents.isFocused();
      this.options.view.setVisible(false);
      this.fit();
      const window = this.hostWindow;
      if (hadFocus && window && !window.isDestroyed()) {
        handFocusWithoutActivating(
          window,
          window.webContents,
          (): boolean =>
            this.placementValue === 'hidden' &&
            !contents.isDestroyed() &&
            contents.isFocused(),
        );
      }
    }
    this.options.onPlacementChange();
  }

  raise(window: Window): void {
    if (this.placementValue !== 'floating' || this.hostWindow !== window) {
      return;
    }
    if (window.isDestroyed()) return;
    window.contentView.addChildView(this.options.view);
  }

  isVisible(): boolean {
    const window = this.hostWindow;
    if (!window || window.isDestroyed() || this.options.shell.isDestroyed()) {
      return false;
    }
    if (this.placementValue === 'docked') {
      return true;
    }
    if (this.placementValue === 'floating') {
      return !this.paintingValue && window.isVisible();
    }
    if (this.placementValue === 'full') {
      return this.options.shell.isVisible();
    }
    return false;
  }

  isFocused(): boolean {
    const window = this.hostWindow;
    if (
      this.placementValue === 'hidden' ||
      !window ||
      window.isDestroyed() ||
      this.options.shell.isDestroyed()
    ) {
      return false;
    }
    const contents = this.contents;
    return (
      !contents.isDestroyed() && window.isFocused() && contents.isFocused()
    );
  }

  refit(): void {
    this.fit();
  }

  focus(): void {
    const contents = this.contents;
    if (!contents.isDestroyed()) contents.focus();
  }

  dispose(): void {
    this.generation += 1;
    this.paintingValue = false;
    this.detach();
    this.placementValue = 'hidden';
  }

  private attach(window: Window, layer: 'top' | 'bottom'): void {
    if (this.hostWindow === window) {
      if (layer === 'top') {
        window.contentView.addChildView(this.options.view);
      } else if (this.layer === 'top') {
        window.contentView.removeChildView(this.options.view);
        window.contentView.addChildView(this.options.view, 0);
      }
      this.layer = layer;
      return;
    }
    this.detach();
    if (layer === 'top') {
      window.contentView.addChildView(this.options.view);
    } else {
      window.contentView.addChildView(this.options.view, 0);
    }
    this.layer = layer;
    window.on('resize', this.fitToHost);
    window.on('closed', this.onHostClosed);
    window.on('focus', this.onHostFocusChange);
    window.on('blur', this.onHostFocusChange);
    this.hostWindow = window;
  }

  private detach(): void {
    const window = this.hostWindow;
    this.hostWindow = null;
    if (!window) return;
    window.removeListener('resize', this.fitToHost);
    window.removeListener('closed', this.onHostClosed);
    window.removeListener('focus', this.onHostFocusChange);
    window.removeListener('blur', this.onHostFocusChange);
    if (!window.isDestroyed()) {
      window.contentView.removeChildView(this.options.view);
    }
  }

  private floatingRect(window: Window): HostRect {
    const content = window.getContentBounds();
    return this.options.floatingBounds({
      width: content.width,
      height: content.height,
    });
  }

  private paintedAt(layout: AppAdvisorViewLayout, rect: HostRect): boolean {
    const painted = this.painted;
    return (
      painted !== null &&
      painted.layout === layout &&
      painted.width === rect.width &&
      painted.height === rect.height
    );
  }

  private fit(): void {
    const window = this.hostWindow;
    if (!window || window.isDestroyed()) return;
    const content = window.getContentBounds();
    if (window === this.options.shell) {
      this.options.view.setBounds({
        x: 0,
        y: 0,
        width: content.width,
        height: content.height,
      });
      if (this.placementValue === 'full') {
        this.painted = {
          layout: 'full',
          width: content.width,
          height: content.height,
        };
      }
      return;
    }
    if (this.layoutValue === 'docked') {
      const rect = this.dockRect;
      if (rect !== null) {
        this.options.view.setBounds(rect);
        if (this.placementValue === 'docked') {
          this.painted = {
            layout: 'docked',
            width: rect.width,
            height: rect.height,
          };
        }
      }
      this.options.view.setVisible(
        this.placementValue === 'docked' && rect !== null && this.dockVisible,
      );
      return;
    }
    const panel = this.floatingRect(window);
    if (this.paintingValue) {
      this.options.view.setBounds({
        x: content.width - 1,
        y: content.height - 1,
        width: panel.width,
        height: panel.height,
      });
      return;
    }
    this.options.view.setBounds(panel);
    if (this.placementValue === 'floating') {
      this.painted = {
        layout: 'floating',
        width: panel.width,
        height: panel.height,
      };
    }
  }
}
