import { randomUUID } from 'node:crypto';
import type { BrowserCertificateRequest } from '@canopy/execution-engine/types/browser';
import {
  certificateFitsHost,
  certificatePromptTarget,
  certificateTrustKey,
  fingerprintHex,
  type CertificatePromptTarget,
} from '../remote-control/client/web-preview/preview-certificates';

const CERTIFICATE_PROMPT_LIFETIME_MS = 2 * 60 * 1000;

export interface ObservedCertificate {
  data: string;
  fingerprint: string;
  subjectName: string;
  issuerName: string;
}

export interface CertificatePromptsDeps {
  now(): number;
  show(deviceId: string, request: BrowserCertificateRequest | null): void;
  session(deviceId: string): object | null;
  trust(
    deviceId: string,
    key: string,
    session: object,
  ): Promise<'trusted' | 'limit' | 'unavailable'>;
  reopen(deviceId: string, url: string): Promise<void>;
}

interface PendingPrompt {
  deviceId: string;
  session: object;
  key: string;
  target: CertificatePromptTarget;
  request: BrowserCertificateRequest;
  timer: ReturnType<typeof setTimeout>;
}

export function observeCertificateErrors(
  prompts: RemotePreviewCertificatePrompts,
  tab: { browserId: string; deviceId: string },
): (
  event: unknown,
  url: string,
  error: string,
  certificate: ObservedCertificate,
  callback: unknown,
  isMainFrame: boolean,
) => void {
  return (_event, url, error, certificate, _callback, isMainFrame) => {
    prompts.observe(tab, { url, error, isMainFrame, certificate });
  };
}

export class RemotePreviewCertificatePrompts {
  private readonly pending = new Map<string, PendingPrompt>();
  private readonly shown = new Map<string, string>();

  constructor(private readonly deps: CertificatePromptsDeps) {}

  observe(
    tab: { browserId: string; deviceId: string },
    details: {
      url: string;
      error: string;
      isMainFrame: boolean;
      certificate: ObservedCertificate;
    },
  ): void {
    const target = certificatePromptTarget(details);
    if (target === null) return;
    if (
      !certificateFitsHost(
        details.certificate.data,
        target.host,
        this.deps.now(),
      )
    )
      return;
    const fingerprint = fingerprintHex(details.certificate.fingerprint);
    const key = certificateTrustKey(
      target.host,
      details.certificate.fingerprint,
    );
    if (fingerprint === null || key === null) return;
    const session = this.deps.session(tab.deviceId);
    if (session === null) return;
    this.end(tab.browserId);
    const request: BrowserCertificateRequest = {
      id: `certificate-${randomUUID()}`,
      browserId: tab.browserId,
      origin: target.origin,
      fingerprint,
      subject: details.certificate.subjectName,
      issuer: details.certificate.issuerName,
      expiresAt: this.deps.now() + CERTIFICATE_PROMPT_LIFETIME_MS,
    };
    const timer = setTimeout(
      () => this.end(tab.browserId),
      CERTIFICATE_PROMPT_LIFETIME_MS,
    );
    timer.unref?.();
    this.pending.set(tab.browserId, {
      deviceId: tab.deviceId,
      session,
      key,
      target,
      request,
      timer,
    });
    this.showNext(tab.deviceId);
  }

  async answer(
    answer: {
      browserId: string;
      certificateRequestId: string;
      answer: 'trust' | 'cancel';
    },
    senderDeviceId: string,
  ): Promise<'trusted' | 'cancelled' | 'limit' | 'unavailable' | 'stale'> {
    const prompt = this.pending.get(answer.browserId);
    if (
      !prompt ||
      prompt.request.id !== answer.certificateRequestId ||
      prompt.deviceId !== senderDeviceId ||
      this.shown.get(prompt.deviceId) !== answer.browserId
    )
      return 'stale';
    this.end(answer.browserId);
    if (answer.answer !== 'trust') return 'cancelled';
    const outcome = await this.deps.trust(
      prompt.deviceId,
      prompt.key,
      prompt.session,
    );
    if (outcome === 'trusted')
      await this.deps.reopen(prompt.deviceId, prompt.target.url);
    return outcome;
  }

  end(browserId: string): void {
    const prompt = this.pending.get(browserId);
    if (!prompt) return;
    clearTimeout(prompt.timer);
    this.pending.delete(browserId);
    if (this.shown.get(prompt.deviceId) !== browserId) return;
    this.shown.delete(prompt.deviceId);
    this.deps.show(prompt.deviceId, null);
    this.showNext(prompt.deviceId);
  }

  endAll(deviceId: string): void {
    for (const [browserId, prompt] of Array.from(this.pending))
      if (prompt.deviceId === deviceId) this.end(browserId);
  }

  private showNext(deviceId: string): void {
    if (this.shown.has(deviceId)) return;
    for (const [browserId, prompt] of this.pending) {
      if (prompt.deviceId !== deviceId) continue;
      this.shown.set(deviceId, browserId);
      this.deps.show(deviceId, prompt.request);
      return;
    }
  }
}
