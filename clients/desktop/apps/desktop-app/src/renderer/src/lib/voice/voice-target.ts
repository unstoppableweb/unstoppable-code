/**
 * Adapter for showing and inserting a take's transcript in an editor
 * surface. One implementation exists today (Slate chat editor).
 */
export interface VoiceTarget {
  /**
   * Show the take's words so far at the cursor, in their own style, without
   * putting them in the draft. An empty string clears them. Keyboard edits
   * made while recording are never touched.
   */
  preview(text: string): void;
  /**
   * Insert one take's transcript at the current cursor, once, after the take
   * has finished, and clear its preview. Blank text leaves the draft
   * unchanged.
   */
  commitFinal(text: string): void;
}
