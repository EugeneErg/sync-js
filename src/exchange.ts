import { type AskedPortion, type PortionAnswer, PROTOCOL } from './protocol.js';

const TOGETHER = 10; // ms: what is asked for meanwhile goes in one request
const LONGEST_PAUSE = 60_000;

/** The whole request has failed: there is no connection, or the server has refused it. */
export class RequestFailure extends Error {
  override readonly name = 'RequestFailure';

  /**
   * @param status 0 without an answer
   * @param code   by which a program knows it: "unauthenticated", "no_connection"
   * @param after  ms to wait, when the server says so
   */
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly after: number | null = null,
  ) {
    super(message);
  }

  get isPassing(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

/** Somebody who waits for a portion. */
export interface Asking {
  /** Made when the request goes, and again if it is repeated; null when it is needed no more. */
  asked(): AskedPortion | null;
  answered(answer: PortionAnswer): void;
  /** @param isLast nothing will be repeated by itself */
  failed(failure: RequestFailure, isLast: boolean): void;
}

export interface Connection {
  readonly url: string;
  readonly fetch: typeof fetch;
  readonly headers: () => HeadersInit | Promise<HeadersInit>;
}

/** Sends what is asked for, packed together, until it is answered. */
export class Exchange {
  private waiting: Asking[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;

  /** @param settled is called after all the portions of an answer have been told */
  constructor(
    private readonly connection: Connection,
    private readonly settled: () => void,
  ) {}

  ask(asking: Asking): void {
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

  close(): void {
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

    let answers: Readonly<Record<string, PortionAnswer>>;

    try {
      answers = await this.request(reads);
    } catch (failure) {
      this.failed(failure as RequestFailure, [...asked.values()]);
      this.settled();

      return;
    }

    this.failures = 0;

    for (const [name, asking] of asked) {
      const answer = answers[name] ?? { kind: 'error', error: { code: 'internal', detail: 'The server has not answered this.' } };

      if (asked.size > 1 && answer.kind === 'error' && ['too_many', 'too_heavy'].includes(answer.error.code)) {
        void this.send([asking]); // alone it may fit
      } else {
        asking.answered(answer);
      }
    }

    this.settled();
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

  /** @throws RequestFailure and nothing else */
  private async request(reads: Readonly<Record<string, AskedPortion>>): Promise<Readonly<Record<string, PortionAnswer>>> {
    let response: Response;

    try {
      const headers = new Headers(await this.connection.headers());
      headers.set('Content-Type', 'application/json');
      headers.set('Sync-Protocol', PROTOCOL);
      response = await this.connection.fetch(`${this.connection.url}/read`, { method: 'POST', headers, body: JSON.stringify({ reads }) });
    } catch (error) {
      throw new RequestFailure(0, 'no_connection', error instanceof Error ? error.message : 'There is no connection.');
    }

    const body = (await response.json().catch(() => null)) as { reads?: Readonly<Record<string, PortionAnswer>>; code?: string; detail?: string } | null;

    if (!response.ok) {
      const seconds = Number(response.headers.get('Retry-After') ?? NaN);

      throw new RequestFailure(response.status, body?.code ?? 'unknown', body?.detail ?? `The server has answered ${String(response.status)}.`, Number.isNaN(seconds) ? null : seconds * 1000);
    }

    if (body?.reads === undefined) {
      throw new RequestFailure(0, 'no_connection', 'What has answered is not the server of sync.');
    }

    return body.reads;
  }
}

/** 1, 2, 4 … 60 seconds, and up to a half more by chance: or all would come at one moment. */
export function pause(failures: number): number {
  return Math.min(1000 * 2 ** failures, LONGEST_PAUSE) * (1 + Math.random() / 2);
}
