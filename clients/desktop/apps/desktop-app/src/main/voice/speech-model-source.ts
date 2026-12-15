import { readFile, stat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  DEFAULT_SPEECH_MODEL,
  LEGACY_LINUX_DICTATION_MODELS,
  type SpeechModelFile,
  type StoredSpeechModel,
} from '@canopy/core-runtime/dictation';
import { DEFAULT_VOICE_MODEL } from '@canopy/core-runtime/voice';
import type { AsrModelFiles } from '../voice-call/config';
import { getDictationModelsDir } from '../lib/paths';

/*
 * Read-only speech model directory resolution in Electron main (CAN-9909).
 * core-daemon owns every download, verification, cancellation, and removal
 * under `<dataDir>/dictation/models`. Main only checks the verified marker
 * before handing a directory to native speech/synthesis engines, and does
 * not import the daemon's speech model writer module.
 */

const VERIFIED_MARKER = '.verified.json';
const MODEL_ID = /^[a-z0-9][a-z0-9._-]*$/;
const FILE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

interface VerifiedMarker {
  readonly id: string;
  readonly files: readonly {
    readonly path: string;
    readonly sizeBytes: number;
    readonly sha256: string;
  }[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function installedPath(
  model: Pick<StoredSpeechModel, 'source'>,
  file: Pick<SpeechModelFile, 'path'>,
): string | null {
  if (model.source === 'recognition') {
    const base = posix.basename(file.path);
    return FILE_NAME.test(base) ? base : null;
  }
  const segments = file.path.split('/');
  if (!segments.every((segment) => FILE_NAME.test(segment))) return null;
  return join(...segments);
}

async function readMarker(directory: string): Promise<VerifiedMarker | null> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(directory, VERIFIED_MARKER), 'utf8'),
    );
    if (
      isRecord(parsed) &&
      typeof parsed.id === 'string' &&
      Array.isArray(parsed.files)
    ) {
      return {
        id: parsed.id,
        files: parsed.files.flatMap((file) =>
          isRecord(file) &&
          typeof file.path === 'string' &&
          typeof file.sizeBytes === 'number' &&
          typeof file.sha256 === 'string'
            ? [
                {
                  path: file.path,
                  sizeBytes: file.sizeBytes,
                  sha256: file.sha256,
                },
              ]
            : [],
        ),
      };
    }
  } catch {
    // Missing or unreadable: not verified.
  }
  return null;
}

async function isVerifiedSpeechModelInstalled(
  modelsDir: string,
  entry: StoredSpeechModel,
): Promise<boolean> {
  if (!MODEL_ID.test(entry.id)) return false;
  const directory = join(modelsDir, entry.id);
  const marker = await readMarker(directory);
  if (!marker || marker.id !== entry.id) return false;
  if (marker.files.length !== entry.files.length) return false;
  for (const [index, file] of entry.files.entries()) {
    const recorded = marker.files[index];
    if (
      !recorded ||
      recorded.path !== file.path ||
      recorded.sizeBytes !== file.sizeBytes ||
      recorded.sha256 !== file.sha256
    ) {
      return false;
    }
    const rel = installedPath(entry, file);
    if (rel === null) return false;
    try {
      const info = await stat(join(directory, rel));
      if (!info.isFile() || info.size !== file.sizeBytes) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** A verified recognition model directory and its architecture. */
export interface InstalledSpeechModel {
  readonly directory: string;
  readonly architecture: string;
}

/**
 * The directory and architecture of this version's speech model, or null
 * when no verified copy is installed. No engine receives a partial download.
 */
export async function resolveInstalledSpeechModel(): Promise<InstalledSpeechModel | null> {
  const modelsDir = getDictationModelsDir();
  const model = DEFAULT_SPEECH_MODEL;
  if (!(await isVerifiedSpeechModelInstalled(modelsDir, model))) return null;
  return {
    directory: join(modelsDir, model.id),
    architecture: model.architecture,
  };
}

/** The verified legacy copy for Linux dictation's migration fallback. */
export async function resolveInstalledLegacyDictationModel(): Promise<InstalledSpeechModel | null> {
  if (hostPlatformOperatingSystem() !== 'linux') return null;
  const modelsDir = getDictationModelsDir();
  for (const model of LEGACY_LINUX_DICTATION_MODELS) {
    if (await isVerifiedSpeechModelInstalled(modelsDir, model)) {
      return {
        directory: join(modelsDir, model.id),
        architecture: model.architecture,
      };
    }
  }
  return null;
}

/** The shared recognition model, as the speech worker loads it. */
export async function installedAsrModel(): Promise<AsrModelFiles | null> {
  const model = await resolveInstalledSpeechModel();
  if (model === null) return null;
  return {
    root: model.directory,
    model: model.architecture === 'small-streaming' ? 'small' : 'medium',
  };
}

/**
 * The directory of this version's verified voices, or null when none is
 * installed. The speech engine is only ever given a directory whose marker
 * matches the manifest.
 */
export async function resolveInstalledVoiceModel(): Promise<string | null> {
  const modelsDir = getDictationModelsDir();
  if (!(await isVerifiedSpeechModelInstalled(modelsDir, DEFAULT_VOICE_MODEL))) {
    return null;
  }
  return join(modelsDir, DEFAULT_VOICE_MODEL.id);
}
