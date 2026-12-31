import { REPLAY_MASK_CLASS } from '../../lib/replay-privacy';

export interface TabSlot {
  readonly left: number;
  readonly width: number;
}

export interface LiveTabReorderLayout {
  readonly targetIndex: number;
  readonly draggedLeft: number;
  readonly shifts: readonly number[];
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

export function computeLiveTabReorder(
  slots: readonly TabSlot[],
  fromIndex: number,
  desiredLeft: number,
): LiveTabReorderLayout {
  const dragged = slots[fromIndex];
  const first = slots[0];
  const last = slots[slots.length - 1];
  if (dragged === undefined || first === undefined || last === undefined) {
    return {
      targetIndex: fromIndex,
      draggedLeft: desiredLeft,
      shifts: slots.map(() => 0),
    };
  }
  const second = slots[1];
  const gap =
    second === undefined
      ? 0
      : Math.max(0, second.left - (first.left + first.width));
  const pitch = dragged.width + gap;
  const min = first.left;
  const max = Math.max(min, last.left + last.width - dragged.width);
  const draggedLeft = clamp(desiredLeft, min, max);

  const others = slots
    .map((slot, index) => ({
      index,
      width: slot.width,
      origin: slot.left,
      packedLeft: index < fromIndex ? slot.left : slot.left - pitch,
    }))
    .filter((other) => other.index !== fromIndex);

  let target = 0;
  let nearest = Number.POSITIVE_INFINITY;
  for (let place = 0; place <= others.length; place += 1) {
    const before = others[place - 1];
    const restLeft =
      before === undefined ? min : before.packedLeft + before.width + gap;
    const distance = Math.abs(draggedLeft - restLeft);
    if (distance < nearest) {
      nearest = distance;
      target = place;
    }
  }

  const shifts = slots.map(() => 0);
  others.forEach((other, position) => {
    shifts[other.index] =
      other.packedLeft + (position >= target ? pitch : 0) - other.origin;
  });
  return { targetIndex: target, draggedLeft, shifts };
}

export type LiveTabReorderMode = 'strip' | 'detached';

export interface LiveTabReorderOptions {
  readonly bar: HTMLElement;
  readonly dragged: HTMLElement;
  readonly tabs: readonly HTMLElement[];
  readonly grabClientX: number;
  readonly title: string;
  readonly maskTitle?: boolean;
}

const SETTLE_DURATION_MS = 200;
const SETTLE_EASING = 'cubic-bezier(0.2, 0, 0, 1)';
const CHIP_OFFSET_PX = 12;

const TRANSPARENT_PIXEL_SRC =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

let transparentDragImage: HTMLImageElement | null = null;

export function transparentTabDragImage(
  ownerDocument: Document,
): HTMLImageElement {
  if (
    transparentDragImage === null ||
    transparentDragImage.ownerDocument !== ownerDocument
  ) {
    transparentDragImage = ownerDocument.createElement('img');
    transparentDragImage.width = 1;
    transparentDragImage.height = 1;
    transparentDragImage.src = TRANSPARENT_PIXEL_SRC;
  }
  return transparentDragImage;
}

const HOVER_STALE_ATTRIBUTE = 'data-live-hover-stale';

function holdHoverUntilPointerMoves(bar: HTMLElement): void {
  const ownerDocument = bar.ownerDocument;
  bar.setAttribute(HOVER_STALE_ATTRIBUTE, '');
  const release = (): void => {
    bar.removeAttribute(HOVER_STALE_ATTRIBUTE);
    ownerDocument.removeEventListener('mousemove', onMouseMove, true);
    ownerDocument.removeEventListener('pointerdown', onPointerDown, true);
    ownerDocument.removeEventListener('dragstart', release, true);
  };
  let stalePoint: { readonly x: number; readonly y: number } | null = null;
  const onMouseMove = (event: MouseEvent): void => {
    if (event.movementX !== 0 || event.movementY !== 0) {
      release();
    } else if (stalePoint === null) {
      stalePoint = { x: event.clientX, y: event.clientY };
    } else if (
      stalePoint.x !== event.clientX ||
      stalePoint.y !== event.clientY
    ) {
      release();
    }
  };
  const onPointerDown = (event: PointerEvent): void => {
    release();
    if (!('elementFromPoint' in ownerDocument)) {
      return;
    }
    const pressed = ownerDocument.elementFromPoint(
      event.clientX,
      event.clientY,
    );
    if (pressed === null || !bar.contains(pressed)) {
      return;
    }
    const forget = (): void => {
      ownerDocument.removeEventListener('click', onClick, true);
      ownerDocument.removeEventListener('pointerdown', forget, true);
    };
    const onClick = (click: MouseEvent): void => {
      forget();
      const target = click.target;
      if (
        target instanceof Node &&
        target !== pressed &&
        target.contains(pressed) &&
        ownerDocument.elementFromPoint(click.clientX, click.clientY) === pressed
      ) {
        pressed.dispatchEvent(
          new MouseEvent('click', {
            bubbles: true,
            cancelable: true,
            clientX: click.clientX,
            clientY: click.clientY,
          }),
        );
      }
    };
    ownerDocument.addEventListener('click', onClick, true);
    ownerDocument.addEventListener('pointerdown', forget, true);
  };
  ownerDocument.addEventListener('mousemove', onMouseMove, true);
  ownerDocument.addEventListener('pointerdown', onPointerDown, true);
  ownerDocument.addEventListener('dragstart', release, true);
}

export class LiveTabReorder {
  mode: LiveTabReorderMode = 'strip';

  private readonly slots: readonly TabSlot[];
  private readonly fromIndex: number;
  private readonly grabOffset: number;
  private readonly bandTop: number;
  private readonly bandBottom: number;
  private readonly bandLeft: number;
  private readonly bandRight: number;
  private readonly view: Window | null;
  private readonly reducedMotion: boolean;
  private layout: LiveTabReorderLayout;
  private pointerX: number;
  private pointerY: number;
  private frame: number | null = null;
  private chip: HTMLElement | null = null;
  private held: readonly number[] | null = null;
  private finished = false;
  private readonly scroller: HTMLElement | null;
  private readonly startScrollLeft: number;
  private readonly onScroll = (): void => {
    if (!this.finished) {
      this.pointerMoved(this.pointerX, this.pointerY);
    }
  };

  static start(options: LiveTabReorderOptions): LiveTabReorder | null {
    const fromIndex = options.tabs.indexOf(options.dragged);
    for (const tab of options.tabs) {
      for (const animation of tab.getAnimations?.() ?? []) {
        animation.cancel();
      }
    }
    const band = (
      options.bar.closest<HTMLElement>('.canopy-panel-group-title') ??
      options.bar
    ).getBoundingClientRect();
    const slots = options.tabs.map((tab): TabSlot => {
      const rect = tab.getBoundingClientRect();
      return { left: rect.left, width: rect.width };
    });
    if (
      fromIndex === -1 ||
      band.height <= 0 ||
      slots.some((slot) => slot.width <= 0)
    ) {
      return null;
    }
    return new LiveTabReorder(options, slots, fromIndex, band);
  }

  private constructor(
    private readonly options: LiveTabReorderOptions,
    slots: readonly TabSlot[],
    fromIndex: number,
    band: DOMRect,
  ) {
    this.slots = slots;
    this.fromIndex = fromIndex;
    const slot = slots[fromIndex];
    this.grabOffset = options.grabClientX - (slot?.left ?? 0);
    this.bandTop = band.top;
    this.bandBottom = band.bottom;
    this.bandLeft = band.left;
    this.bandRight = band.right;
    this.view = options.bar.ownerDocument.defaultView;
    this.reducedMotion =
      this.view?.matchMedia?.('(prefers-reduced-motion: reduce)').matches ===
      true;
    this.pointerX = options.grabClientX;
    this.pointerY = (band.top + band.bottom) / 2;
    this.layout = computeLiveTabReorder(slots, fromIndex, slot?.left ?? 0);
    this.scroller = options.dragged.closest<HTMLElement>(
      '.canopy-panel-tab-strip',
    );
    this.startScrollLeft = this.scroller?.scrollLeft ?? 0;
    this.scroller?.addEventListener('scroll', this.onScroll, {
      passive: true,
    });
  }

  get targetIndex(): number {
    return this.layout.targetIndex;
  }

  get moved(): boolean {
    return this.layout.targetIndex !== this.fromIndex;
  }

  pointerMoved(clientX: number, clientY: number): LiveTabReorderMode {
    if (this.finished) {
      return this.mode;
    }
    this.pointerX = clientX;
    this.pointerY = clientY;
    this.mode =
      clientY >= this.bandTop &&
      clientY <= this.bandBottom &&
      clientX >= this.bandLeft &&
      clientX <= this.bandRight
        ? 'strip'
        : 'detached';
    if (this.mode === 'strip') {
      const scrolled = (this.scroller?.scrollLeft ?? 0) - this.startScrollLeft;
      this.layout = computeLiveTabReorder(
        this.slots,
        this.fromIndex,
        clientX + scrolled - this.grabOffset,
      );
    }
    this.scheduleDraw();
    return this.mode;
  }

  private scheduleDraw(): void {
    if (this.frame !== null) {
      return;
    }
    const request = this.view?.requestAnimationFrame?.bind(this.view);
    if (request === undefined) {
      this.draw();
      return;
    }
    let ran = false;
    const frame = request((): void => {
      ran = true;
      this.frame = null;
      this.draw();
    });
    if (!ran) {
      this.frame = frame;
    }
  }

  private draw(): void {
    if (this.finished) {
      return;
    }
    const { dragged, tabs } = this.options;
    const slot = this.slots[this.fromIndex];
    const inStrip = this.mode === 'strip';
    tabs.forEach((tab, index) => {
      if (tab === dragged) {
        return;
      }
      const shift = inStrip ? (this.layout.shifts[index] ?? 0) : 0;
      tab.setAttribute('data-live-shift', '');
      tab.style.transform = `translateX(${shift}px)`;
    });
    dragged.setAttribute('data-live-drag', this.mode);
    dragged.style.transform = `translateX(${
      inStrip ? this.layout.draggedLeft - (slot?.left ?? 0) : 0
    }px)`;
    this.drawChip(!inStrip);
  }

  private drawChip(visible: boolean): void {
    if (!visible) {
      this.chip?.remove();
      this.chip = null;
      return;
    }
    if (this.chip === null) {
      const ownerDocument = this.options.bar.ownerDocument;
      this.chip = ownerDocument.createElement('div');
      this.chip.className = 'canopy-panel-tab-drag-chip';
      if (this.options.maskTitle === true)
        this.chip.classList.add(REPLAY_MASK_CLASS);
      this.chip.setAttribute('aria-hidden', 'true');
      this.chip.textContent = this.options.title;
      ownerDocument.body.appendChild(this.chip);
    }
    this.chip.style.transform = `translate(${this.pointerX + CHIP_OFFSET_PX}px, ${
      this.pointerY + CHIP_OFFSET_PX
    }px)`;
  }

  private clear(): void {
    this.scroller?.removeEventListener('scroll', this.onScroll);
    if (this.frame !== null) {
      this.view?.cancelAnimationFrame?.(this.frame);
      this.frame = null;
    }
    for (const tab of this.options.tabs) {
      tab.removeAttribute('data-live-shift');
      tab.removeAttribute('data-live-drag');
      tab.style.removeProperty('transform');
    }
    this.chip?.remove();
    this.chip = null;
  }

  hold(): void {
    if (this.finished) {
      return;
    }
    if (this.frame !== null) {
      this.view?.cancelAnimationFrame?.(this.frame);
      this.frame = null;
    }
    this.draw();
    this.held = this.options.tabs.map(
      (tab) => tab.getBoundingClientRect().left,
    );
  }

  finish(): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    const { dragged, tabs } = this.options;
    const drawn =
      this.held ?? tabs.map((tab) => tab.getBoundingClientRect().left);
    this.clear();
    holdHoverUntilPointerMoves(this.options.bar);
    if (this.reducedMotion) {
      return;
    }
    tabs.forEach((tab, index) => {
      const offset = (drawn[index] ?? 0) - tab.getBoundingClientRect().left;
      if (Math.abs(offset) < 0.5 || typeof tab.animate !== 'function') {
        return;
      }
      if (tab === dragged) {
        tab.setAttribute('data-live-drag', 'settle');
      }
      const animation = tab.animate(
        [
          { transform: `translateX(${offset}px)` },
          { transform: 'translateX(0)' },
        ],
        { duration: SETTLE_DURATION_MS, easing: SETTLE_EASING },
      );
      const landed = (): void => {
        if (tab.getAttribute('data-live-drag') === 'settle') {
          tab.removeAttribute('data-live-drag');
        }
      };
      animation.addEventListener('finish', landed);
      animation.addEventListener('cancel', landed);
    });
  }

  dispose(): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.clear();
  }
}
