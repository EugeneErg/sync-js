import type { Connection } from './connection.js';
import { RequestFailure } from './connection.js';
import { randomId } from './ids.js';
import type { Json } from './protocol.js';
import type { OpenStorage } from './storage.js';

const PIECE = 900_000; // bytes: nginx takes no request over 1 MB, until it is told to
const SMALLEST = 50_000;
const DAY = 86_400_000;
const BEGINNINGS = 3; // the server may forget a file while it goes

interface KeptFile {
  readonly blob: Blob;
  readonly at: number;
}

/** How much of the files of a command is on the server, in bytes. */
export interface Upload {
  readonly sent: number;
  readonly size: number;
}

/** The file is not on this device. */
export class LostFile extends Error {
  override readonly name = 'LostFile';
}

/** The files the user has chosen: keeps them on the device, and brings them to the server by pieces, by tus. */
export class Files {
  /** Those on their way to the storage. */
  private readonly saving = new Map<string, Promise<void>>();
  /** All of them is on the server. */
  private readonly whole = new Set<string>();
  /** The server may know of them. */
  private readonly begun = new Set<string>();
  private readonly uploads = new Map<string, Upload>();
  private piece = PIECE;

  /**
   * @param url  where the files are brought
   * @param told one more piece is there
   */
  constructor(
    private readonly opened: Promise<OpenStorage>,
    private readonly connection: Connection,
    private readonly url: string,
    private readonly told: () => void,
  ) {}

  /** @returns the name of the file, for a command: it may be given at once */
  add(blob: Blob): string {
    const name = `file_${randomId()}`;
    const saved = this.save(name, { blob, at: Date.now() });
    saved.then(() => { this.saving.delete(name); }, () => undefined); // a command that needs it tells of the failure
    this.saving.set(name, saved);
    this.uploads.set(name, { sent: 0, size: blob.size });

    return name;
  }

  /** The files are on the device. */
  async saved(names: readonly string[]): Promise<void> {
    await Promise.all(names.map((name) => this.saving.get(name) ?? Promise.resolve()));
  }

  async blob(name: string): Promise<Blob | null> {
    await this.saving.get(name);
    const file = await (await this.opened).change((tables) => tables.get('files', name));

    return (file as unknown as KeptFile | undefined)?.blob ?? null;
  }

  isWhole(name: string): boolean {
    return this.whole.has(name);
  }

  /** The server has told that the file is not there. */
  missed(name: string): void {
    this.whole.delete(name);
  }

  progress(names: readonly string[]): Upload {
    const uploads = names.map((name) => this.uploads.get(name) ?? { sent: 0, size: 0 });

    return Object.freeze({ sent: uploads.reduce((sum, { sent }) => sum + sent, 0), size: uploads.reduce((sum, { size }) => sum + size, 0) });
  }

  /** Nobody needs the files any more. */
  async remove(names: readonly string[]): Promise<void> {
    if (names.length > 0) {
      await (await this.opened).change(async (tables) => {
        for (const name of names) {
          await tables.delete('files', name);
        }
      });
    }
  }

  /** Removes what was chosen long ago, and no command speaks of it. */
  async tidy(needed: ReadonlySet<string>): Promise<void> {
    await (await this.opened).change(async (tables) => {
      for (const [name, file] of await tables.all('files')) {
        if (!needed.has(name as string) && (file as unknown as KeptFile).at < Date.now() - DAY) {
          await tables.delete('files', name);
        }
      }
    });
  }

  /**
   * Brings all that is left of the file.
   *
   * @param isNeeded asked after every piece
   *
   * @throws LostFile
   * @throws RequestFailure
   */
  async bring(name: string, isNeeded: () => boolean): Promise<void> {
    const blob = await this.blob(name);

    if (blob === null) {
      throw new LostFile('The file is not on this device any more.');
    }

    for (let time = 1; ; time++) {
      const { address, sent } = await this.begin(name, blob);

      try {
        await this.go(name, blob, address, sent, isNeeded);

        return;
      } catch (failure) {
        // the server knows another offset, or nothing of the file: it tells of that when asked to begin
        if (!(failure instanceof RequestFailure) || ![404, 409, 410].includes(failure.status)) {
          throw failure;
        }

        if (time === BEGINNINGS) {
          throw new RequestFailure(0, 'no_connection', failure.message); // later it may go better
        }
      }
    }
  }

  /** The server answers with the same file, when it knows the name: so nothing is to be remembered here. */
  private async begin(name: string, blob: Blob): Promise<{ readonly address: string; readonly sent: number }> {
    const headers = { 'Upload-Length': String(blob.size), 'Upload-Metadata': `name ${btoa(name)}` };
    const isFirst = !this.begun.has(name) && blob.size > 0;
    this.begun.add(name);
    let response: Response;

    try {
      // a small file comes by one request
      response = await (isFirst ? this.connection.bring('POST', this.url, { ...headers, ...PIECE_TYPE }, blob.slice(0, this.piece)) : this.connection.bring('POST', this.url, headers));
    } catch (failure) {
      if (!isFirst || (failure as RequestFailure).status !== 413) {
        throw failure;
      }

      response = await this.connection.bring('POST', this.url, headers); // whether it is the piece or the file that is too large
      this.shrink(failure as RequestFailure);
    }

    const location = response.headers.get('Location');

    if (location === null) {
      throw new RequestFailure(0, 'no_connection', 'What has answered takes no files.');
    }

    return { address: /^https?:/.test(this.url) ? new URL(location, this.url).href : location, sent: this.reached(name, blob, response, 0) };
  }

  private async go(name: string, blob: Blob, address: string, from: number, isNeeded: () => boolean): Promise<void> {
    let sent = from;

    while (sent < blob.size) {
      if (!isNeeded()) {
        return;
      }

      let response: Response;

      try {
        response = await this.connection.bring('PATCH', address, { 'Upload-Offset': String(sent), ...PIECE_TYPE }, blob.slice(sent, sent + this.piece));
      } catch (failure) {
        if ((failure as RequestFailure).status !== 413) {
          throw failure;
        }

        this.shrink(failure as RequestFailure);
        continue;
      }

      const reached = this.reached(name, blob, response, sent);

      if (reached <= sent) {
        throw new RequestFailure(0, 'no_connection', 'The server has taken nothing of the file.');
      }

      sent = reached;
    }

    this.whole.add(name);
  }

  private reached(name: string, blob: Blob, response: Response, otherwise: number): number {
    const sent = Number(response.headers.get('Upload-Offset') ?? otherwise);
    this.uploads.set(name, { sent, size: blob.size });
    this.told();

    return sent;
  }

  /** What stands before the server takes no such large requests. */
  private shrink(failure: RequestFailure): void {
    this.piece = Math.floor(this.piece / 2);

    if (this.piece < SMALLEST) {
      this.piece = PIECE;

      throw failure;
    }
  }

  private async save(name: string, file: KeptFile): Promise<void> {
    const storage = await this.opened;
    const put = (): Promise<void> => storage.change((tables) => tables.put('files', name, file as unknown as Json));

    await put().catch(async () => {
      // what the user has chosen is worth more than what can be read again
      await storage.change(async (tables) => {
        await tables.clear('reads');
        await tables.clear('uses');
      });
      await put();
    });
  }
}

const PIECE_TYPE = { 'Content-Type': 'application/offset+octet-stream' };

/** The names of the files among the arguments of a command. */
export function fileNames(files: readonly string[] | undefined, args: Readonly<Record<string, unknown>>): string[] {
  return (files ?? []).flatMap((name) => ([args[name] ?? []].flat() as string[]));
}
