import { PROTOCOL } from './protocol.js';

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

/** Sends to the server. */
export class Connection {
  constructor(
    private readonly url: string,
    private readonly send: typeof fetch,
    private readonly headers: () => HeadersInit | Promise<HeadersInit>,
  ) {}

  /**
   * @param field what the answer of a server of sync has for sure
   *
   * @throws RequestFailure and nothing else
   */
  async post<Answer extends object>(path: string, body: object, field: keyof Answer & string): Promise<Answer> {
    let response: Response;

    try {
      const headers = new Headers(await this.headers());
      headers.set('Content-Type', 'application/json');
      headers.set('Sync-Protocol', PROTOCOL);
      response = await this.send(this.url + path, { method: 'POST', headers, body: JSON.stringify(body) });
    } catch (error) {
      throw new RequestFailure(0, 'no_connection', error instanceof Error ? error.message : 'There is no connection.');
    }

    const answer = (await response.json().catch(() => null)) as (Answer & { code?: string; detail?: string }) | null;

    if (!response.ok) {
      const seconds = Number(response.headers.get('Retry-After') ?? NaN);

      throw new RequestFailure(response.status, answer?.code ?? 'unknown', answer?.detail ?? `The server has answered ${String(response.status)}.`, Number.isNaN(seconds) ? null : seconds * 1000);
    }

    if (answer === null || !(field in answer)) {
      throw new RequestFailure(0, 'no_connection', 'What has answered is not the server of sync.');
    }

    return answer;
  }
}

/** 1, 2, 4 … 60 seconds, and up to a half more by chance: or all would come at one moment. */
export function pause(failures: number): number {
  return Math.min(1000 * 2 ** failures, LONGEST_PAUSE) * (1 + Math.random() / 2);
}
