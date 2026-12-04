import { z } from 'zod';

const personalCatalogIdSchema = z.string().uuid();

/** A workspace manifest's personal catalog id, as the desktop config read accepts it. */
export { personalCatalogIdSchema };
