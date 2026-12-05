const MAX_VERIFICATION_MS = 2 * 60_000;
const MAX_RECEIPTS = 512;

interface Receipt {
  ownerId: number;
  expiresAt: number;
  finish?: () => void;
}

export class McpVerificationAttempts {
  private readonly receipts = new Map<string, Receipt>();
  private readonly current = new Map<string, Receipt>();

  private prune(now: number): void {
    for (const [key, receipt] of this.receipts) {
      if (receipt.expiresAt > now) continue;
      receipt.finish?.();
      this.receipts.delete(key);
    }
  }

  begin(
    ownerId: number,
    verificationId: string,
    serverId: string,
    configId: string,
    deadlineMs: number,
  ):
    | { signal: AbortSignal; isCurrent: () => boolean; finish: () => void }
    | undefined {
    const now = Date.now();
    this.prune(now);
    const key = `${ownerId}:${verificationId}`;
    if (
      !Number.isSafeInteger(deadlineMs) ||
      deadlineMs <= now ||
      deadlineMs > now + MAX_VERIFICATION_MS ||
      this.receipts.has(key) ||
      this.receipts.size >= MAX_RECEIPTS
    )
      return undefined;
    const target = `${serverId}:${configId}`;
    this.current.get(target)?.finish?.();
    const controller = new AbortController();
    const receipt: Receipt = { ownerId, expiresAt: deadlineMs };
    const finish = (): void => {
      clearTimeout(timer);
      if (this.current.get(target) === receipt) this.current.delete(target);
      delete receipt.finish;
      controller.abort();
    };
    const timer = setTimeout(finish, deadlineMs - now);
    timer.unref();
    receipt.finish = finish;
    this.receipts.set(key, receipt);
    this.current.set(target, receipt);
    return {
      signal: controller.signal,
      isCurrent: () =>
        this.current.get(target) === receipt && Date.now() < deadlineMs,
      finish,
    };
  }

  cancelRunning(ownerId: number, verificationId: string): void {
    this.receipts.get(`${ownerId}:${verificationId}`)?.finish?.();
  }

  cancelOwner(ownerId: number): void {
    for (const receipt of this.receipts.values()) {
      if (receipt.ownerId === ownerId) receipt.finish?.();
    }
  }

  cancel(ownerId: number, verificationId: string): void {
    const now = Date.now();
    this.prune(now);
    const key = `${ownerId}:${verificationId}`;
    const receipt = this.receipts.get(key);
    if (receipt) receipt.finish?.();
    else if (this.receipts.size < MAX_RECEIPTS)
      this.receipts.set(key, { ownerId, expiresAt: now + MAX_VERIFICATION_MS });
  }
}
