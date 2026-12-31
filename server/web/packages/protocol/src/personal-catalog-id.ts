import { z } from 'zod';

const personalCatalogIdSchema = z.string().uuid();

export { personalCatalogIdSchema };
