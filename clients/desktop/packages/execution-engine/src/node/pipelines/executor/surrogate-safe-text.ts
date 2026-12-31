export class SurrogatePairGuard {
  private held = '';

  get heldLength(): number {
    return this.held.length;
  }

  take(text: string): string {
    const combined = this.held.length === 0 ? text : this.held + text;
    this.held = '';
    if (combined.length === 0) return '';
    const last = combined.charCodeAt(combined.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      this.held = combined.charAt(combined.length - 1);
      return combined.slice(0, -1);
    }
    return combined;
  }

  flush(): string {
    const held = this.held;
    this.held = '';
    return held;
  }
}
