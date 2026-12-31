/**
 * CAN-10593 (L-3): whether main treats the daemon vault as the Linear key's
 * only custody: the saved-key presence and the pipeline bindings read the
 * daemon, and search never re-seeds from the file. Saves keep their file
 * path here; the owned save is L-3b's own instruction. Compiled off, paired
 * with the reserved `linear-token.owned` row; L-3b turns both on once the
 * owned save lands and the Linear preview, scope and team-key readers move
 * to the daemon. A bundled value, never an environment variable. Its own
 * module, so importers read `boolean`.
 */
export const LINEAR_TOKEN_OWNED_CUSTODY: boolean = false;
