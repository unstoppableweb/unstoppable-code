import { readFile, stat } from 'node:fs/promises';
import { join, posix } from 'node:path';
import {
  DEFAULT_SPEECH_MODEL,
  type SpeechModelFile,
  type StoredSpeechModel,
} from '@canopy/core-runtime/dictation';
import { DEFAULT_VOICE_MODEL } from '@canopy/core-runtime/voice';
import type { AsrModelFiles } from '../voice-call/config';
import { getDictationModelsDir } from '../lib/paths';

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
  } catch {}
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

export interface InstalledSpeechModel {
  readonly directory: string;
  readonly architecture: string;
}

export async function resolveInstalledSpeechModel(): Promise<InstalledSpeechModel | null> {
  const modelsDir = getDictationModelsDir();
  const model = DEFAULT_SPEECH_MODEL;
  if (!(await isVerifiedSpeechModelInstalled(modelsDir, model))) return null;
  return {
    directory: join(modelsDir, model.id),
    architecture: model.architecture,
  };
}

export async function installedAsrModel(): Promise<AsrModelFiles | null> {
  const model = await resolveInstalledSpeechModel();
  if (model === null) return null;
  return {
    root: model.directory,
    model: model.architecture === 'small-streaming' ? 'small' : 'medium',
  };
}

export async function resolveInstalledVoiceModel(): Promise<string | null> {
  const modelsDir = getDictationModelsDir();
  if (!(await isVerifiedSpeechModelInstalled(modelsDir, DEFAULT_VOICE_MODEL))) {
    return null;
  }
  return join(modelsDir, DEFAULT_VOICE_MODEL.id);
}
