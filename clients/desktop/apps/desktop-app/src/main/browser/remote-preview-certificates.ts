import { randomUUID } from 'node:crypto';
import type { BrowserCertificateRequest } from '@canopy/execution-engine/types/browser';
import {
  certificateFitsHost,
  certificatePromptTarget,
  certificateTrustKey,
  fingerprintHex,
  type CertificatePromptTarget,
} from '../remote-control/client/web-preview/preview-certificates';

/**
 * The prompts for a paired computer's self-signed localhost certificates
 * in its preview tabs (CAN-8745; docs/remote-control-protocol.md
 * "Self-signed certificates in a preview tab").
 *
 * - Only a preview tab's own page prompts (`certificatePromptTarget`), and
 *   only the person answers, in that computer's main window.
 * - One prompt waits per tab: a newer one in the same tab replaces it. One
 *   shows per computer; the rest wait behind it.
 * - A prompt ends when answered, after `CERTIFICATE_PROMPT_LIFETIME_MS`,
 *   when its tab navigates or closes, or when the preview closes.
 * - Trusting moves the computer's preview to a partition that also trusts
 *   the certificate, then reopens only the prompting tab there. The
 *   computer's other preview tabs close.
 */

export const CERTIFICATE_PROMPT_LIFETIME_MS = 2 * 60 * 1000;

/** A certificate as Electron's `certificate-error` reports it. */
export interface ObservedCertificate {
  /** PEM. */
  data: string;
  fingerprint: string;
  subjectName: string;
  issuerName: string;
}

export interface CertificatePromptsDeps {
  now(): number;
  lifetimeMs?: number;
  /** Shows `request` in `deviceId`'s window, or clears it (`null`). */
  show(deviceId: string, request: BrowserCertificateRequest | null): void;
  /** `deviceId`'s open preview session, which a prompt is bound to. */
  session(deviceId: string): object | null;
  /**
   * Moves `deviceId`'s preview to a partition that also trusts `key`, only
   * while `session` is still the open one.
   */
  trust(
    deviceId: string,
    key: string,
    session: object,
  ): Promise<'trusted' | 'limit' | 'unavailable'>;
  /**
   * Closes `deviceId`'s preview tabs and reopens only the prompting one, at
   * `url`. The others don't reopen: a tab's last address may be one the
   * request rules refused.
   */
  reopen(deviceId: string, url: string): Promise<void>;
}

interface PendingPrompt {
  deviceId: string;
  /** The session the prompt was shown in; the grant is bound to it. */
  session: object;
  key: string;
  target: CertificatePromptTarget;
  request: BrowserCertificateRequest;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * A preview tab's `certificate-error` listener. It only observes: it never
 * calls `preventDefault` or the callback, for any frame. Answering a
 * subresource's error, either way, crashes Electron 45's main process, and
 * leaving it unanswered is Chromium's own refusal (spike on CAN-8745).
 */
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
  /** By tab, in the order they asked. */
  private readonly pending = new Map<string, PendingPrompt>();
  /** The tab whose prompt each computer's window shows. */
  private readonly shown = new Map<string, string>();

  constructor(private readonly deps: CertificatePromptsDeps) {}

  /** A preview tab's certificate error; prompts if it may. */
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
    // A wrong name or date hides behind the untrusted issuer Chromium reports.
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
    const lifetime = this.deps.lifetimeMs ?? CERTIFICATE_PROMPT_LIFETIME_MS;
    const request: BrowserCertificateRequest = {
      id: `certificate-${randomUUID()}`,
      browserId: tab.browserId,
      origin: target.origin,
      fingerprint,
      subject: details.certificate.subjectName,
      issuer: details.certificate.issuerName,
      expiresAt: this.deps.now() + lifetime,
    };
    const timer = setTimeout(() => this.end(tab.browserId), lifetime);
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

  /**
   * The person's answer, from `senderDeviceId`'s main window. Only the
   * prompt that window shows can be answered.
   */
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

  /** Ends `browserId`'s prompt, if any: it navigated, closed or timed out. */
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

  /** Ends every prompt of `deviceId`, whose preview closed. */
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
