/**
 * CAN-10602 (G-4b-1): workflow runs on an AI gateway may continue after the
 * app quits, admitted by the daemon from its own gateway custody. Off until
 * G-3 serves that custody and G-4b-2 qualifies the runs: until then main
 * records no gateway route evidence, and such runs pause on `gateway` at quit.
 */
export const PIPELINE_GATEWAY_SURVIVAL: boolean = false;
