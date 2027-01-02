import type { CanopyToolVisualImages } from '@canopy/execution-engine/node/canopy-tools/visuals';
import { isAbsolute, join, resolve } from 'node:path';
import { getCodexRuntimeService } from '../codex/runtime-service';
import { VISUAL_PREPARED_MAX_BYTES } from '@canopy/agent-transcript/lib/visual-ref';
import {
  getAuthorizedFileRoots,
  readAuthorizedRegularFile,
  type AuthorizedFileRoots,
} from '../lib/authorized-file-open';

export interface VisualPreparationHost {
  scope: { projectId: string; worktreeId: string };
  cwd: string;
}

const IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const IMAGE_REFERENCE =
  /(["'`])([^"'`]*?\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg))\1|url\(\s*([^\s"'()]+\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg))\s*\)/gi;

const SVG_ROOT =
  /^\s*(?:<\?xml[^>]*>\s*)?(?:(?:<!--[^]*?-->|<!DOCTYPE\s+svg\b[^>[]*(?:\[[^\]]*\])?\s*>)\s*)*<svg(?:\s|>)/i;

function imageMime(bytes: Buffer): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return 'image/png';
  if (
    bytes.length >= 3 &&
    bytes[0] === 255 &&
    bytes[1] === 216 &&
    bytes[2] === 255
  )
    return 'image/jpeg';
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6)))
    return 'image/gif';
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  )
    return 'image/webp';
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 4, 8) === 'ftyp' &&
    /^(avif|avis)$/.test(bytes.toString('ascii', 8, 12))
  )
    return 'image/avif';
  if (bytes.length >= 2 && bytes.toString('ascii', 0, 2) === 'BM')
    return 'image/bmp';
  if (
    bytes.length >= 4 &&
    bytes[0] === 0 &&
    bytes[1] === 0 &&
    (bytes[2] === 1 || bytes[2] === 2) &&
    bytes[3] === 0
  )
    return 'image/x-icon';
  if (
    SVG_ROOT.test(
      bytes
        .subarray(0, 1024)
        .toString('utf8')
        .replace(/^\uFEFF/, ''),
    )
  )
    return 'image/svg+xml';
  return undefined;
}

export async function inlineVisualImages(
  html: string,
  host: VisualPreparationHost,
): Promise<CanopyToolVisualImages> {
  let roots: AuthorizedFileRoots | undefined;
  const cache = new Map<string, string>();
  const unreadable = new Set<string>();
  const encountered = new Set<string>();
  const refused = new Set<string>();
  const prepared: string[] = [];
  const htmlBytes = Buffer.byteLength(html, 'utf8');
  let preparedBytes = 0;
  let walkedBytes = 0;
  const append = (text: string): number => {
    const bytes = Buffer.byteLength(text, 'utf8');
    prepared.push(text);
    preparedBytes += bytes;
    return bytes;
  };
  let cursor = 0;
  const imageReference = new RegExp(IMAGE_REFERENCE.source, 'gi');
  let match: RegExpExecArray | null;
  while ((match = imageReference.exec(html)) !== null) {
    const candidate = match[2] ?? match[3];
    if (!candidate || /^(?:data:|blob:|https?:|\/\/)/i.test(candidate))
      continue;
    const start = match.index;
    const written = match[0];
    walkedBytes += append(html.slice(cursor, start));
    const restBytes = htmlBytes - walkedBytes;
    cursor = start + written.length;
    walkedBytes += Buffer.byteLength(written, 'utf8');
    if (/^(?:\\\\|\\\?\?\\|\\GLOBALROOT\\)/i.test(candidate)) {
      refused.add(candidate);
      append(written);
      continue;
    }
    const path = isAbsolute(candidate)
      ? candidate
      : resolve(host.cwd, candidate);
    encountered.add(path);
    if (encountered.size > 32) return { ok: false, reason: 'tooManyImages' };
    let url = cache.get(path);
    if (!url) {
      try {
        if (!roots) {
          const extraRoots: string[] = [];
          try {
            const { codexHome } =
              await getCodexRuntimeService().getCanonicalState();
            extraRoots.push(join(codexHome, 'generated_images'));
          } catch {}
          roots = await getAuthorizedFileRoots(host.scope, {
            images: true,
            extraRoots,
          });
        }
        const remaining = VISUAL_PREPARED_MAX_BYTES - preparedBytes - restBytes;
        if (remaining < 32) return { ok: false, reason: 'tooLarge' };
        if (unreadable.has(path)) throw new Error('Image already refused');
        const bytes = await readAuthorizedRegularFile(
          path,
          roots,
          Math.min(IMAGE_MAX_BYTES, Math.floor((remaining * 3) / 4)),
        );
        if (bytes.length > IMAGE_MAX_BYTES) throw new Error('Image too large');
        const mime = imageMime(bytes);
        if (!mime) throw new Error('Not an image');
        url = `data:${mime};base64,${bytes.toString('base64')}`;
        cache.set(path, url);
      } catch {
        if (roots) unreadable.add(path);
        refused.add(candidate);
        append(written);
        continue;
      }
    }
    append(match[1] ? `${match[1]}${url}${match[1]}` : `url(${url})`);
    if (preparedBytes + (htmlBytes - walkedBytes) > VISUAL_PREPARED_MAX_BYTES)
      return { ok: false, reason: 'tooLarge' };
  }
  append(html.slice(cursor));
  if (preparedBytes > VISUAL_PREPARED_MAX_BYTES)
    return { ok: false, reason: 'tooLarge' };
  return {
    ok: true,
    value: {
      html: prepared.join(''),
      unresolvedImagePaths: Array.from(refused),
    },
  };
}
