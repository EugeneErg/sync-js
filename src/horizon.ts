import type { Known, Outcome } from './protocol.js';

/** Which commands of this client the data of one answer hold already. */
export class Horizon {
  private readonly waiting: ReadonlySet<number>;

  constructor(known: Omit<Known, 'client'> | null, outcomes: readonly Outcome[] = []) {
    const finished = new Set(outcomes.map(({ seq }) => seq));
    this.since = Math.max(known?.since ?? 0, ...finished);
    this.waiting = new Set([...(known?.waiting ?? []), ...between(known?.since ?? 0, this.since)].filter((seq) => !finished.has(seq)));
  }

  private readonly since: number;

  /** What the storage keeps of it. */
  get kept(): { readonly since: number; readonly waiting: readonly number[] } {
    return { since: this.since, waiting: [...this.waiting] };
  }

  has(seq: number): boolean {
    return seq <= this.since && !this.waiting.has(seq);
  }
}

/** The numbers after the first and up to the last. */
function between(after: number, last: number): number[] {
  return Array.from({ length: last - after }, (_, index) => after + 1 + index);
}
