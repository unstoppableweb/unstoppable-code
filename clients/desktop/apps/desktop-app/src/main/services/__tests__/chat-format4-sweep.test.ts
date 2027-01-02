import { DESKTOP_OPERATIONS } from '@canopy/desktop-instrumentation/operations';

const FIELDS = [
  'format4_event',
  'format4_reason',
  'format4_attempt',
  'format4_duration_bucket',
  'format4_remaining_bucket',
  'format4_pause_reason',
  'format4_lost_records_bucket',
  'format4_trigger',
];

describe('format 4 telemetry payloads', () => {
  it('declares exactly the eight content-free keys', () => {
    expect(DESKTOP_OPERATIONS['canopy.chat_storage_format4']).toEqual({
      kind: 'product',
      posthogEvent: 'chat:storage_format4_update',
      contextKeys: FIELDS,
    });
  });
});
