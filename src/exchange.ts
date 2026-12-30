import { type Connection, pause, type RequestFailure } from './connection.js';
import { Horizon } from './horizon.js';
import { type AskedPortion, ended, type Known, type Outcome, type PortionAnswer, type ReadsAnswer } from './protocol.js';

const TOGETHER = 10; // ms: what is asked for meanwhile goes in one request
/** Somebody who waits for a portion. */
export interface Asking {
  /** Made when the request goes, and again if it is repeated; null when it is needed no more. */
  asked(): AskedPortion | null;
  /** @param horizon which commands the data hold */
  answered(answer: PortionAnswer, horizon: Horizon): void;
  /** @param isLast nothing will be repeated by itself */
  failed(failure: RequestFailure, isLast: boolean): void;
}

/** What the exchange tells of. */
export interface Told {
  /** What the client knows of its commands now; null, when the server does none. */
  known(): Known | null;
  /** Before the data that came with them. */
  learned(outcomes: readonly Outcome[]): void;
  /** After all the portions of an answer have been told. */
  settled(): void;
}

/** Sends what is asked for, packed together, until it is answered. */
export class Exchange {
  private waiting: Asking[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;
  private isClosed = false;

  /** What was known when the requests that are on their way were sent. */
  private readonly underway = new Set<Horizon>();

  constructor(
    private readonly connection: Connection,
    private readonly told: Told,
  ) {}

  ask(asking: Asking): void {
    if (this.isClosed) {
      return;
    }

    this.waiting.push(asking);

    if (this.failures === 0) {
      this.timer ??= setTimeout(() => { this.go(); }, TOGETHER);
    }
  }

  /** There is a reason to think that the connection is back. */
  wake(): void {
    if (this.waiting.length > 0) {
      clearTimeout(this.timer);
      this.go();
    }
  }

  /** Whether every answer on its way will hold the command. */
  holds(seq: number): boolean {
    return [...this.underway].every((horizon) => horizon.has(seq));
  }

  close(): void {
    this.isClosed = true;
    clearTimeout(this.timer);
    this.waiting = [];
  }

  private go(): void {
    const pack = this.waiting;
    this.waiting = [];
    this.timer = undefined;
    void this.send(pack);
  }

  private async send(pack: readonly Asking[]): Promise<void> {
    const reads: Record<string, AskedPortion> = {};
    const asked = new Map<string, Asking>();

    for (const asking of pack) {
      const portion = asking.asked();

      if (portion !== null) {
        const name = `p${String(asked.size)}`;
        reads[name] = portion;
        asked.set(name, asking);
      }
    }

    if (asked.size === 0) {
      return;
    }

    const known = this.told.known();
    const before = new Horizon(known);
    this.underway.add(before);
    let answer: ReadsAnswer;

    try {
      answer = await this.connection.post<ReadsAnswer>('/read', { ...known, reads }, 'reads');
    } catch (failure) {
      this.underway.delete(before);
      this.failed(failure as RequestFailure, [...asked.values()]);
      this.told.settled();

      return;
    }

    const outcomes = ended(answer.outcomes);
    const horizon = new Horizon(known, outcomes);
    this.underway.delete(before);
    this.failures = 0;
    this.told.learned(outcomes);

    for (const [name, asking] of asked) {
      const told = answer.reads[name] ?? { kind: 'error', error: { code: 'internal', detail: 'The server has not answered this.' } };

      if (asked.size > 1 && told.kind === 'error' && ['too_many', 'too_heavy'].includes(told.error.code)) {
        void this.send([asking]); // alone it may fit
      } else {
        asking.answered(told, horizon);
      }
    }

    this.told.settled();
  }

  private failed(failure: RequestFailure, pack: readonly Asking[]): void {
    if (failure.status === 413 && pack.length > 1) {
      const half = Math.ceil(pack.length / 2);
      void this.send(pack.slice(0, half));
      void this.send(pack.slice(half));

      return;
    }

    for (const asking of pack) {
      asking.failed(failure, !failure.isPassing);
    }

    if (failure.isPassing) {
      this.waiting.unshift(...pack);
      clearTimeout(this.timer);
      this.timer = setTimeout(() => { this.go(); }, Math.max(pause(this.failures++), failure.after ?? 0));
    }
  }
}
