import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { writeFileAtomically } from '../lib/atomic-file';
import { isMissingFileError } from '../lib/fs-utils';

const RemoteWebPreviewFileSchema = z.object({
  version: z.literal(1),
  allowWebPreview: z.boolean(),
});

const FLUSH_TIMEOUT_MS = 2_000;

export class RemoteWebPreviewStore {
  private desired: boolean | null = null;
  private choices = 0;
  private saved: boolean | null = null;
  private onSaved = false;
  private load: Promise<void> | null = null;
  private savedUnknown = false;
  private waiting: Array<{
    choice: number;
    resolve: () => void;
    reject: (error: unknown) => void;
  }> = [];
  private chain: Promise<void> = Promise.resolve();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelayMs: number;
  private disposed = false;
  private closing = false;

  constructor(
    private readonly path: string,
    private readonly options: {
      retryMs?: number;
      writeFile?: (path: string, contents: string) => Promise<void>;
      readFile?: (path: string) => Promise<string>;
    } = {},
  ) {
    this.retryDelayMs = options.retryMs ?? 1_000;
  }

  peek(): boolean {
    return this.onSaved;
  }

  choiceUnread(): boolean {
    return this.saved !== null && this.savedUnknown && this.choices === 0;
  }

  async read(): Promise<boolean> {
    await this.loaded();
    return this.peek();
  }

  set(allow: boolean): Promise<void> {
    if (this.closing)
      return Promise.reject(new Error('This computer is quitting.'));
    this.desired = allow;
    this.choices += 1;
    if (!allow) this.onSaved = false;
    const choice = this.choices;
    const answer = new Promise<void>((resolve, reject) => {
      this.waiting.push({ choice, resolve, reject });
    });
    void this.enqueue().catch(() => undefined);
    return answer;
  }

  async flush(): Promise<void> {
    this.closing = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.disposed) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      this.enqueue().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, FLUSH_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  dispose(): void {
    this.disposed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private enqueue(): Promise<void> {
    const run = this.chain.then(() => this.writeLatest());
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async writeLatest(): Promise<void> {
    await this.loaded();
    const value = this.desired;
    const choice = this.choices;
    if (value === null || choice === 0) return;
    if (value === this.saved && !this.savedUnknown) {
      if (value) this.onSaved = true;
      this.answer(choice, null);
      return;
    }
    try {
      await mkdir(dirname(this.path), { recursive: true });
      const contents = `${JSON.stringify({ version: 1, allowWebPreview: value }, null, 2)}\n`;
      await (this.options.writeFile
        ? this.options.writeFile(this.path, contents)
        : writeFileAtomically(this.path, contents, {
            mode: 0o600,
            durable: true,
          }));
    } catch (error) {
      this.savedUnknown = true;
      this.onSaved = false;
      if (value && this.choices === choice) this.desired = false;
      if (this.desired === false) this.scheduleRetry();
      this.answer(choice, { error });
      throw error;
    }
    this.saved = value;
    this.savedUnknown = false;
    if (value && this.choices === choice) this.onSaved = true;
    this.retryDelayMs = this.options.retryMs ?? 1_000;
    this.answer(choice, null);
  }

  private answer(choice: number, failure: { error: unknown } | null): void {
    const answered = this.waiting.filter((call) => call.choice <= choice);
    this.waiting = this.waiting.filter((call) => call.choice > choice);
    for (const call of answered) {
      if (failure && call.choice === choice) call.reject(failure.error);
      else call.resolve();
    }
  }

  private scheduleRetry(): void {
    if (this.disposed || this.closing || this.retryTimer) return;
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(delay * 2, 60_000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.disposed || this.closing) return;
      void this.enqueue().catch(() => undefined);
    }, delay);
    this.retryTimer.unref?.();
  }

  private loaded(): Promise<void> {
    if (this.saved !== null) return Promise.resolve();
    this.load ??= this.readFile().then(({ value, known }) => {
      this.load = null;
      if (this.saved !== null) return;
      this.saved = value;
      this.savedUnknown = !known;
      const desired = this.desired ?? value;
      this.desired = desired;
      this.onSaved = desired && value;
    });
    return this.load;
  }

  private async readFile(): Promise<{ value: boolean; known: boolean }> {
    let text: string;
    try {
      text = await (this.options.readFile
        ? this.options.readFile(this.path)
        : readFile(this.path, 'utf8'));
    } catch (error) {
      const missing = isMissingFileError(error);
      return { value: missing, known: missing };
    }
    try {
      const parsed = RemoteWebPreviewFileSchema.safeParse(JSON.parse(text));
      if (parsed.success)
        return { value: parsed.data.allowWebPreview, known: true };
    } catch {}
    return { value: false, known: false };
  }
}
