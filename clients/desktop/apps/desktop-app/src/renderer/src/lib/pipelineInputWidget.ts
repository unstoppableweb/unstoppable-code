import type { PipelineInputDef } from '@canopy/execution-engine/types/pipeline';
import {
  formatJsonInputDefault,
  formatPipelineInputDefault,
  isValidJsonInputValue,
} from './pipelineTriggerInputs';

export function hasTypedWidget(def: PipelineInputDef): boolean {
  const type = def.type ?? 'string';
  if (type === 'boolean' || type === 'number') {
    return true;
  }
  if (type === 'choice') {
    return (def.options?.length ?? 0) > 0;
  }
  return false;
}

export function valueFitsTypedWidget(
  value: string,
  def: PipelineInputDef,
): boolean {
  if (value === '') {
    return true;
  }
  const type = def.type ?? 'string';
  if (type === 'string') {
    return true;
  }
  if (type === 'boolean') {
    return value === 'true' || value === 'false';
  }
  if (type === 'number') {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
      return false;
    }
    if (def.min !== undefined && parsed < def.min) {
      return false;
    }
    if (def.max !== undefined && parsed > def.max) {
      return false;
    }
    return true;
  }
  if (type === 'choice') {
    return def.options ? def.options.includes(value) : true;
  }
  if (type === 'json') {
    return isValidJsonInputValue(value);
  }
  return true;
}

export function getTypedInputInitialValue(def: PipelineInputDef): string {
  const type = def.type ?? 'string';
  if (def.default !== undefined) {
    return type === 'json'
      ? formatJsonInputDefault(def.default)
      : formatPipelineInputDefault(def.default);
  }
  if (type === 'boolean') {
    return 'false';
  }
  if (type === 'choice') {
    return def.options?.[0] ?? '';
  }
  return '';
}
