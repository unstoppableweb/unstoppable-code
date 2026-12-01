interface LinuxDownloadCompanions {
  checksumsUrl: string;
  cliArchiveUrl: string;
}

/** Infer companions only for a canonical, version-scoped publisher artifact. */
export function getLinuxDownloadCompanions(
  url: string,
  filename: string,
): LinuxDownloadCompanions | undefined {
  const legacyMatch =
    /^desktop--[a-z0-9-]+--([0-9A-Za-z.+-]+)--(?:stable|rc|internal)--linux-(?:x64|arm64)--[a-f0-9]{40}\.deb$/.exec(
      filename,
    );
  const currentMatch =
    /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*-([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)-linux-(?:x64|arm64)\.deb$/.exec(
      filename,
    );
  const match = currentMatch ?? legacyMatch;
  if (!match || match[0] !== filename) return undefined;

  try {
    const parsed = new URL(url);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return undefined;
    }
    const segments = parsed.pathname.split('/');
    const kindIndex = segments.length - 4;
    if (
      segments[kindIndex] !== 'desktop' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(segments[kindIndex + 1] ?? '') ||
      decodeURIComponent(segments[kindIndex + 2] ?? '') !== match[1] ||
      decodeURIComponent(segments[kindIndex + 3] ?? '') !== filename
    ) {
      return undefined;
    }

    const stamp = filename.slice('desktop--'.length, -'.deb'.length);
    const manifest = currentMatch
      ? `${filename.slice(0, -'.deb'.length)}.sha256`
      : `linux--${stamp}--SHA256SUMS`;
    const cli = currentMatch
      ? filename.replace(/-linux-(x64|arm64)\.deb$/, '-cli-linux-$1.tar.gz')
      : `cli--${stamp}.tar.gz`;
    segments.pop();
    const checksumsUrl = `${parsed.origin}${segments.join('/')}/${encodeURIComponent(manifest)}`;
    // Replace the publisher kind, never a desktop segment in the CDN base.
    // The artifact prefix is independent of the brand ID embedded in the stamp.
    segments[kindIndex] = 'cli';
    const cliArchiveUrl = `${parsed.origin}${segments.join('/')}/${encodeURIComponent(cli)}`;
    return { checksumsUrl, cliArchiveUrl };
  } catch {
    return undefined;
  }
}
