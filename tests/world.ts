import type { AskedPortion, Json, Page, PortionAnswer, Selected } from '../src/protocol.js';

type Row = Readonly<Record<string, Json>>;
type Selects = Readonly<Record<string, Selected>>;

const LINKS: Readonly<Record<string, readonly [type: string, owner: string]>> = { 'book reviews': ['review', 'book'], 'comment replies': ['comment', 'parent'] };

/** A server of records that hold lists: it gives them by pages at any depth, always whole. Records stand by their numbers. */
export class World {
  readonly asked: Readonly<Record<string, AskedPortion>>[] = [];
  /** Instead of the usual answer to one portion. */
  portion: (asked: AskedPortion) => PortionAnswer | null = () => null;
  isDown = false;

  constructor(readonly rows: Record<string, Map<number, Row>>) {}

  readonly fetch = (_url: unknown, init?: RequestInit): Promise<Response> => {
    const { reads = {} } = JSON.parse(init?.body as string) as { reads?: Readonly<Record<string, AskedPortion>> };

    if (this.isDown) {
      return Promise.reject(new TypeError('There is no connection.'));
    }

    this.asked.push(reads);

    return Promise.resolve(Response.json({ outcomes: [], failed: [], reads: Object.fromEntries(Object.entries(reads).map(([name, asked]) => [name, this.portion(asked) ?? this.told(asked)])) }));
  };

  /** What was asked for by the lists inside, and with which bounds, request by request. */
  pages(): Json[] {
    return this.asked.map((reads) => Object.values(reads).filter(({ name }) => name === '$record').map(({ args, select }) => [args?.key ?? null, (Object.values(select)[0] as { page: Page }).page as unknown as Json]));
  }

  private told({ name, args, select, page }: AskedPortion): PortionAnswer {
    const refs: { t: string; k: string; v: Record<string, Json> }[] = [];
    const topics = ['all'];
    const mark = null;

    if (name === '$record') {
      const root = this.record(args?.type as string, Number(args?.key), select, refs);

      return { kind: 'full', root, refs, mark, topics };
    }

    const type = name.slice(0, -1);
    const { items, end, more } = this.list(type, (row) => row.parent == null, select, page, refs);

    return { kind: 'full', root: items, refs, mark, topics, end, more };
  }

  private list(type: string, matches: (row: Row) => boolean, select: Selects, page: Page | undefined, refs: Parameters<World['record']>[3]): { readonly [name: string]: Json; items: Json[]; end: string | null; more: boolean } {
    const { size, after, until } = page as Page;
    const within = [...(this.rows[type] ?? [])].filter(([id, row]) => matches(row) && id > Number(after ?? -Infinity) && id <= Number(until ?? Infinity)).sort(([one], [another]) => one - another).map(([id]) => id);
    const given = within.slice(0, size);

    return { items: given.map((id) => this.record(type, id, select, refs)), end: given.length === 0 ? null : String(given.at(-1)), more: within.length > size };
  }

  private record(type: string, id: number, select: Selects, refs: { t: string; k: string; v: Record<string, Json> }[]): Json {
    const row = this.rows[type]?.get(id);

    if (row === undefined) {
      return null;
    }

    const known = refs.find(({ t, k }) => t === type && k === String(id));
    const one = known ?? { t: type, k: String(id), v: {} };

    if (known === undefined) {
      refs.push(one);

      if (type === 'book') {
        one.v.revision = 1;
      }
    }

    for (const [name, chosen] of Object.entries(select)) {
      if (chosen === true) {
        one.v[name] = row[name] ?? null;
      } else if (chosen.repeat !== undefined) {
        one.v[name] = { items: [], end: null, more: [...(this.rows[type] ?? [])].some(([, { parent }]) => parent === id) }; // the tree is always cut here
      } else {
        const [target, owner] = LINKS[`${type} ${chosen.field ?? name}`] as readonly [string, string];
        one.v[name] = this.list(target, (other) => other[owner] === id, chosen.select as Selects, chosen.page, refs);
      }
    }

    return { $: refs.indexOf(one) };
  }
}
