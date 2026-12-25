interface Brought {
  readonly name: string;
  readonly size: number;
  content: Uint8Array;
}

/** A server of tus that knows a file by its name, and a server of one command that needs a file. */
export class Tus {
  readonly files = new Map<string, Brought>();
  /** What was asked for, and how many bytes came. */
  readonly asked: string[] = [];
  /** What to do instead of answering, once for each request of files. */
  readonly troubles: ((method: string) => Response | Promise<Response | null> | null)[] = [];
  /** The files of the commands that are done. */
  readonly done: string[][] = [];
  readonly headers: Headers[] = [];
  /** No piece over it comes through. */
  largest = Infinity;
  command: () => object | null = () => null;
  private readonly journal = new Map<number, object>();

  constructor(private readonly address = '/files') {}

  readonly fetch = async (given: unknown, init: RequestInit = {}): Promise<Response> => {
    const url = String(given);

    if (url.endsWith('/commands')) {
      return this.obeyed(JSON.parse(init.body as string) as { commands: { seq: number; name: string; args: Record<string, string | string[]> }[] });
    }

    if (url.endsWith('/read')) {
      return Response.json({ outcomes: [...this.journal.values()], reads: {} });
    }

    const headers = new Headers(init.headers);
    const body = init.body instanceof Blob ? new Uint8Array(await init.body.arrayBuffer()) : new Uint8Array();
    this.asked.push(`${init.method as string} ${String(body.length)}`);
    this.headers.push(headers);
    const trouble = (await this.troubles.shift()?.(init.method as string)) ?? null;

    if (trouble !== null) {
      return trouble;
    }

    if (body.length > this.largest) {
      return new Response('<h1>Too large</h1>', { status: 413 });
    }

    return url === this.address ? this.begun(headers, body) : this.continued(url, headers, body);
  };

  /** The contents by the numbers, as text. */
  contents(): string[] {
    return [...this.files.values()].map(({ content }) => new TextDecoder().decode(content));
  }

  private begun(headers: Headers, body: Uint8Array): Response {
    const name = atob((headers.get('Upload-Metadata') as string).replace('name ', ''));
    const file = this.files.get(name) ?? { name, size: Number(headers.get('Upload-Length')), content: new Uint8Array() };
    this.files.set(name, file);

    if (file.content.length === 0) {
      file.content = body;
    }

    return new Response(null, { status: 201, headers: { 'Location': `/files/${name}`, 'Upload-Offset': String(file.content.length) } });
  }

  private continued(url: string, headers: Headers, body: Uint8Array): Response {
    const file = this.files.get(url.replace(/^.*\//, ''));

    if (file === undefined) {
      return new Response(null, { status: 404 });
    }

    if (Number(headers.get('Upload-Offset')) !== file.content.length) {
      return new Response(null, { status: 409 });
    }

    file.content = new Uint8Array([...file.content, ...body]);

    return new Response(null, { status: 204, headers: { 'Upload-Offset': String(file.content.length) } });
  }

  private obeyed({ commands }: { commands: { seq: number; name: string; args: Record<string, string | string[]> }[] }): Response {
    const outcomes: object[] = [];
    const failed: object[] = [];

    for (const { seq, args } of commands) {
      const names = [args.photo ?? [], args.others ?? []].flat();
      const own = this.command();
      const missing = names.find((name) => this.files.get(name)?.content.length !== this.files.get(name)?.size || !this.files.has(name));
      const error = own ?? (missing === undefined ? null : { code: 'file_missing', detail: `The file ${missing} is not here.` });

      if (this.journal.has(seq)) {
        outcomes.push(this.journal.get(seq) as object);
      } else if (error === null) {
        const outcome = { seq, status: 'done', ids: {}, result: null, topics: [] };
        this.journal.set(seq, outcome);
        this.done.push(names);
        outcomes.push(outcome);
      } else {
        failed.push({ seq, error });
      }
    }

    return Response.json({ outcomes, failed });
  }
}
