import {
  createReferenceProjectWriteHost,
  runProjectWriteConformance,
} from '../projects';

describe('reference project write host', () => {
  runProjectWriteConformance({ describe, it }, createReferenceProjectWriteHost);
});
