/**
 * Version tag for the retrieval-lane semantics behind memory injection.
 *
 * Bump this constant whenever retrieval-lane semantics change (lane set, lane
 * weighting, rerank inputs, gate mechanics — anything that shifts what a
 * rerank/cosine score MEANS for a candidate). It exists because pre-rebuild
 * labels poisoned calibration: judgments collected under old lane semantics
 * described score distributions that no longer existed, and curves built over
 * the mixed population recommended taus for a retriever that was gone.
 * Judgments (`memory_injection_judgments.regime`) and calibration runs
 * (`memory_calibration_runs.regime`) are filtered to the current regime, so a
 * bump cleanly restarts the judged population instead of blending eras.
 */
export const MEMORY_RETRIEVAL_REGIME = 'lanes-v2-2026-08-04';
