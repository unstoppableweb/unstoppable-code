/**
 * CAN-10598: paired with the `model-gateway` and `local-model-gateway`
 * families in the bundled daemon. Off until G-3 activates both rows: main
 * keeps its own gateway stores, sends no custody call and seeds neither family.
 */
export const MODEL_GATEWAY_OWNED_CUSTODY: boolean = false;
