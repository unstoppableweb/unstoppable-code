'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import styles from './linux-apt-signing.module.css';

interface PublicSigningKey {
  fingerprint: string;
  publicKeyUrl: string;
}

function readManifestKeyId(value: unknown): string | null {
  if (
    value === null ||
    typeof value !== 'object' ||
    !('manifestKeyId' in value) ||
    typeof value.manifestKeyId !== 'string' ||
    value.manifestKeyId.length !== 71 ||
    !/^sha256:[a-f0-9]{64}$/.test(value.manifestKeyId) ||
    /^sha256:(.)\1{63}$/.test(value.manifestKeyId)
  ) {
    return null;
  }
  return value.manifestKeyId;
}

function readPublicSigningKey(value: unknown): PublicSigningKey | null {
  if (
    value === null ||
    typeof value !== 'object' ||
    !('fingerprint' in value) ||
    typeof value.fingerprint !== 'string' ||
    !/^[A-Fa-f0-9]{40}$/.test(value.fingerprint) ||
    /^(.)\1{39}$/.test(value.fingerprint) ||
    !('publicKeyUrl' in value) ||
    typeof value.publicKeyUrl !== 'string' ||
    !/^\/landing\/[a-zA-Z0-9_-]+\.gpg$/.test(value.publicKeyUrl)
  ) {
    return null;
  }
  return {
    fingerprint: value.fingerprint.toUpperCase(),
    publicKeyUrl: value.publicKeyUrl,
  };
}

/**
 * One key signs the APT repository and the Arch pacman repository; only the
 * name of the repository its download link is announced for differs.
 */
const REPOSITORY_NAMES = { apt: 'APT', arch: 'Arch Linux' } as const;

/** Public identities are validated independently; absent identities stay hidden. */
export function LinuxAptSigning({
  centered = false,
  repository = 'apt',
}: {
  centered?: boolean;
  repository?: keyof typeof REPOSITORY_NAMES;
}) {
  const pathname = usePathname();
  // Only public download documents may load or display signing identities.
  const onDownloadRoute =
    pathname === '/download' || pathname === '/download/started';
  const [keys, setKeys] = useState<{
    pathname: string | null;
    apt: PublicSigningKey | null;
    manifest: string | null;
  }>({ pathname: null, apt: null, manifest: null });

  useEffect(() => {
    if (!onDownloadRoute) return;
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch('/landing/linux-apt-signing.json', {
          cache: 'no-store',
          credentials: 'omit',
          signal: controller.signal,
        });
        if (!response.ok) return;
        const value: unknown = await response.json();
        if (!controller.signal.aborted) {
          setKeys({
            pathname,
            apt: readPublicSigningKey(value),
            manifest: readManifestKeyId(value),
          });
        }
      } catch {
        // Unavailable public metadata must not invent a signing identity.
      }
    }
    void load();
    return () => controller.abort();
  }, [onDownloadRoute, pathname]);

  // Route-tagged results cannot flash after navigating away or between routes.
  if (
    !onDownloadRoute ||
    keys.pathname !== pathname ||
    (keys.apt === null && keys.manifest === null)
  ) {
    return null;
  }

  const formattedFingerprint = keys.apt?.fingerprint.replace(
    /(.{4})(?=.)/g,
    '$1 ',
  );
  const content = (
    <>
      {keys.apt !== null && (
        <p className={styles.fingerprint}>
          Fingerprint:{' '}
          <a
            className="focus-ring text-xs fg-secondary underline underline-offset-4 transition-colors hover:fg-primary"
            href={keys.apt.publicKeyUrl}
            download
            aria-label={`Download ${REPOSITORY_NAMES[repository]} public key: ${formattedFingerprint}`}
          >
            <code>{formattedFingerprint}</code>
          </a>
        </p>
      )}
      {keys.manifest !== null && (
        <p className={styles.fingerprint}>
          Manifest key: <code>{keys.manifest}</code>
        </p>
      )}
    </>
  );

  return (
    <details
      className={
        centered || pathname === '/download/started'
          ? `${styles.key} ${styles.centered}`
          : styles.key
      }
      data-testid="linux-apt-signing"
    >
      <summary className={styles.summary}>Linux signing keys</summary>
      {content}
    </details>
  );
}
