import type { Session } from 'electron';
import { BrowserProfileError } from '@canopy/desktop-shared/browser-profile-error';

export type FrameLimit = (url: string, frame: 'main' | 'sub') => boolean;

export class BrowserProfileNetworkPolicy {
  private paused = false;
  private readonly controls = new Set<number>();
  private readonly frameLimits = new Map<number, FrameLimit>();
  constructor(native: Session) {
    native.webRequest.onBeforeRequest((details, callback) => {
      const contentsId = details.webContentsId;
      const frame =
        details.resourceType === 'mainFrame'
          ? 'main'
          : details.resourceType === 'subFrame'
            ? 'sub'
            : undefined;
      const limit =
        contentsId === undefined || frame === undefined
          ? undefined
          : this.frameLimits.get(contentsId);
      callback({
        cancel:
          (this.paused &&
            (contentsId === undefined || !this.controls.has(contentsId))) ||
          (limit !== undefined &&
            frame !== undefined &&
            !limit(details.url, frame)),
      });
    });
  }
  get hasControls(): boolean {
    return this.controls.size > 0;
  }
  fence(): void {
    this.paused = true;
  }
  allowControl(contentsId: number): () => void {
    if (!this.paused || !Number.isSafeInteger(contentsId) || contentsId <= 0)
      throw new BrowserProfileError(
        'operation_conflict',
        'Storage verification requires a paused profile.',
      );
    this.controls.add(contentsId);
    return () => {
      this.controls.delete(contentsId);
    };
  }
  limitFrames(contentsId: number, allows: FrameLimit): () => void {
    this.frameLimits.set(contentsId, allows);
    return () => {
      if (this.frameLimits.get(contentsId) === allows)
        this.frameLimits.delete(contentsId);
    };
  }
  resume(): void {
    if (this.controls.size)
      throw new BrowserProfileError(
        'operation_conflict',
        'Storage verification is still active.',
      );
    this.paused = false;
  }
}
