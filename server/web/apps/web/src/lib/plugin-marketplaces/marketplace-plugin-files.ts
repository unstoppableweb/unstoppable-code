import 'server-only';
import { createHash } from 'node:crypto';
import { parseFrontmatterAndBody } from '@canopy/plugin-interop';
import type {
  PluginComponentContent,
  CapabilityBundleFileTreeEntry,
} from '@canopy/protocol';
import { prisma } from '@/lib/prisma';
import { getSystemMarketplacePlugin } from './marketplace-catalog';
import {
  PUBLIC_SYSTEM_IDS,
  isPublicCatalogPluginKey,
} from './public-system-ids';
import {
  boundedDisplayText,
  boundedUtf8Text,
  safeComponentPath,
  validLogoBytes,
  PLUGIN_LOGO_MAX_BYTES,
} from './listing-metadata';

export const COMPONENT_MARKDOWN_MAX_BYTES = 256 * 1024;

export class MarketplacePluginFileInputError extends Error {}

function validateIdentity(marketplaceId: string, pluginKey: string): boolean {
  return (
    Object.values(PUBLIC_SYSTEM_IDS).includes(marketplaceId) &&
    isPublicCatalogPluginKey(pluginKey)
  );
}

/** Full content integrity precedes decoding/truncation, even for large docs. */
async function verifiedBlob(
  entry: CapabilityBundleFileTreeEntry,
): Promise<Uint8Array | null> {
  if (entry.size > 4 * 1024 * 1024) return null;
  const blob = await prisma.capabilityBlob.findUnique({
    where: { sha256: entry.sha256 },
    select: { content: true, size: true },
  });
  if (
    !blob ||
    blob.size !== entry.size ||
    blob.content.byteLength !== entry.size ||
    createHash('sha256').update(blob.content).digest('hex') !== entry.sha256
  )
    return null;
  return blob.content;
}

export async function readMarketplacePluginLogo(
  brand: string,
  marketplaceId: string,
  pluginKey: string,
  version?: string,
): Promise<{ content: Uint8Array; contentType: string } | null> {
  if (version !== undefined && !/^[a-f0-9]{64}$/u.test(version))
    throw new MarketplacePluginFileInputError('Invalid logo version');
  if (!validateIdentity(marketplaceId, pluginKey)) return null;
  const plugin = await getSystemMarketplacePlugin(
    brand,
    marketplaceId,
    pluginKey,
  );
  if (
    !plugin ||
    plugin.logo?.type !== 'asset' ||
    (version !== undefined && version !== plugin.logo.sha256)
  )
    return null;
  const logo = plugin.logo;
  if (logo.size > PLUGIN_LOGO_MAX_BYTES) return null;
  const content = await verifiedBlob(logo);
  if (!content || !validLogoBytes(logo.path, content)) return null;
  return { content, contentType: logo.contentType };
}

export async function readMarketplacePluginComponent(
  brand: string,
  marketplaceId: string,
  pluginKey: string,
  path: string,
): Promise<(PluginComponentContent & { truncated: boolean }) | null> {
  if (!safeComponentPath(path) || !path.endsWith('.md'))
    throw new MarketplacePluginFileInputError('Invalid component path');
  if (!validateIdentity(marketplaceId, pluginKey)) return null;
  const plugin = await getSystemMarketplacePlugin(
    brand,
    marketplaceId,
    pluginKey,
  );
  if (!plugin) return null;
  if (path === 'README.md') {
    return plugin.readme
      ? {
          frontmatter: {},
          body: plugin.readme,
          truncated: plugin.readmeTruncated ?? false,
        }
      : null;
  }
  if (!plugin.componentFiles?.includes(path)) return null;
  const entries = [
    ...(plugin.providerSupport.claude ? plugin.manifests.claude : []),
    ...(plugin.providerSupport.codex ? plugin.manifests.codex : []),
  ];
  const entry = entries.find((item) => item.path === path);
  if (!entry) return null;
  const content = await verifiedBlob(entry);
  if (!content) return null;
  const decoded = boundedUtf8Text(content, COMPONENT_MARKDOWN_MAX_BYTES);
  if (!decoded) return null;
  const parsed = parseFrontmatterAndBody(decoded.text);
  // A closed scalar display allowlist prevents YAML aliases, nested objects,
  // or operational metadata from making an unbounded/arbitrary JSON response.
  const frontmatter: Record<string, unknown> = {};
  for (const key of [
    'name',
    'description',
    'argument-hint',
    'model',
    'license',
    'compatibility',
  ]) {
    const text = boundedDisplayText(
      parsed.frontmatter[key],
      key === 'description' ? 4096 : 256,
    );
    if (text) frontmatter[key] = text;
  }
  for (const key of ['user-invocable', 'disable-model-invocation']) {
    if (typeof parsed.frontmatter[key] === 'boolean')
      frontmatter[key] = parsed.frontmatter[key];
  }
  return { frontmatter, body: parsed.body, truncated: decoded.truncated };
}
