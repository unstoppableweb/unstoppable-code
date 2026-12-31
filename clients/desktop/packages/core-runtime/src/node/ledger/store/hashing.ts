import { createHash } from 'node:crypto';
import {
  toLedgerCanonicalJson,
  type LedgerCanonicalValue,
} from '@canopy/protocol/ledger-sync';

export type { LedgerCanonicalValue };

export function toCanonicalJson(value: LedgerCanonicalValue): string {
  return toLedgerCanonicalJson(value);
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function hashLedgerCanonicalValue(value: LedgerCanonicalValue): string {
  return sha256Hex(toCanonicalJson(value));
}
