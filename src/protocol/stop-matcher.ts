/**
 * Stop sequences that the provider cannot apply itself (Codex has no `stop`,
 * Claude rejects whitespace-only sequences) are applied to the text as it is
 * produced. Text that could be the start of a stop sequence is held back
 * until it is known not to be one.
 */

export function stopSequences(stop: string | string[] | null | undefined): string[] {
  if (stop === undefined || stop === null) return [];
  return (Array.isArray(stop) ? stop : [stop]).filter(s => s.length > 0);
}

export function truncateAtStop(text: string, stops: string[]): { text: string; stopped: boolean } {
  let cut = -1;
  for (const stop of stops) {
    const at = text.indexOf(stop);
    if (at !== -1 && (cut === -1 || at < cut)) cut = at;
  }
  return cut === -1 ? { text, stopped: false } : { text: text.slice(0, cut), stopped: true };
}

export class StopMatcher {
  private buffer = "";
  private hit = false;

  constructor(private readonly stops: string[]) {}

  get stopped(): boolean {
    return this.hit;
  }

  /** Feeds generated text; returns the part that is safe to emit now. */
  push(text: string): string {
    if (this.hit) return "";
    this.buffer += text;
    const result = truncateAtStop(this.buffer, this.stops);
    if (result.stopped) {
      this.hit = true;
      this.buffer = "";
      return result.text;
    }
    const hold = this.pendingPrefixLength();
    const ready = this.buffer.slice(0, this.buffer.length - hold);
    this.buffer = this.buffer.slice(this.buffer.length - hold);
    return ready;
  }

  /** Releases held text once no more text can follow it. */
  flush(): string {
    const rest = this.hit ? "" : this.buffer;
    this.buffer = "";
    return rest;
  }

  /** Length of the longest buffer suffix that begins some stop sequence. */
  private pendingPrefixLength(): number {
    const longest = Math.max(...this.stops.map(s => s.length)) - 1;
    for (let k = Math.min(longest, this.buffer.length); k > 0; k--) {
      const tail = this.buffer.slice(-k);
      if (this.stops.some(stop => stop.startsWith(tail))) return k;
    }
    return 0;
  }
}
