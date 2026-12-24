import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { applied, BrokenAnswer, type Content } from '../src/content.js';
import type { AskedPortion, FullAnswer, PortionAnswer } from '../src/protocol.js';

interface Story {
  readonly about: string;
  readonly user: string;
  readonly steps: readonly {
    readonly user?: string;
    readonly request?: { readonly reads?: Readonly<Record<string, AskedPortion>> };
    readonly response: { readonly reads?: Readonly<Record<string, PortionAnswer>> };
  }[];
}

const directory = new URL('./protocol/', import.meta.url);
const json = (name: string): unknown => JSON.parse(readFileSync(new URL(name, directory), 'utf8'));
const whole = json('whole.json') as Record<string, readonly Readonly<Record<string, FullAnswer>>[]>;
const stories = readdirSync(directory).filter((name) => name.replace('.json', '') in whole);

// the PHP server has told what it would answer to each request anew: the client must come to the same by the differences
describe('the stories of the protocol', () => {
  it.each(stories)('%s', (file) => {
    const story = json(file) as Story;
    const marked = new Map<string, Content>();
    let compared = 0;

    story.steps.forEach((step, number) => {
      for (const [name, answer] of Object.entries(step.response.reads ?? {})) {
        const mark = step.request?.reads?.[name]?.mark ?? null;

        if (answer.kind === 'error') {
          continue;
        }

        const content = applied(mark === null ? null : (marked.get(mark) ?? null), answer);
        const expected = whole[file.replace('.json', '')]?.[number]?.[name];

        if (expected === undefined) {
          throw new Error(`Nothing is known of ${file}.`);
        }

        expect({ ...content, mark: null }, `step ${String(number)}, ${name}`).toEqual(applied(null, expected));
        expect(content.mark).toBe(answer.mark);
        compared++;

        if (content.mark !== null) {
          marked.set(content.mark, content);
        }
      }
    });

    expect(compared + story.steps.length).toBeGreaterThan(0);
  });
});

describe('an answer', () => {
  const full = (refs: FullAnswer['refs'], root: FullAnswer['root'] = null): FullAnswer => ({ kind: 'full', root, refs, mark: null, topics: [] });

  it('gives back data that look like a pointer', () => {
    const content = applied(null, full([{ v: 1 }], [{ $$: 1 }, { $$$: { $$: 2 } }, { $: 0, a: 1 }, { $: 0 }, { a$: 1 }]));

    expect(content.root).toEqual([{ $: 1 }, { $$: { $: 2 } }, { $: 0, a: 1 }, 1, { a$: 1 }]);
  });

  it('gives a value met twice as one object', () => {
    const { root } = applied(null, full([{ v: { amount: '1.00' } }], [{ $: 0 }, { $: 0 }]));

    expect(root).toEqual([{ amount: '1.00' }, { amount: '1.00' }]);
    expect((root as readonly unknown[])[0]).toBe((root as readonly unknown[])[1]);
  });

  it('changes no prototype', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { root } = applied(null, full([], JSON.parse('{"__proto__":{"isAdmin":true},"a":1}') as FullAnswer['root']));

    expect(Object.keys(root as object)).toEqual(['a']);
    expect((root as { isAdmin?: boolean }).isAdmin).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it.each([
    ['a pointer to nothing', null, full([], { $: 0 }), 'There is no number 0 in the answer.'],
    ['a pointer that is no number', null, full([], { $: 'a' }), 'There is no number "a" in the answer.'],
    ['the same as nothing', null, { kind: 'same', mark: 'm' }, 'The server has answered "same" to who has nothing yet.'],
    ['a difference from nothing', null, { kind: 'delta', refs: [], gone: [], mark: 'm', topics: [] }, 'The server has answered "delta" to who has nothing yet.'],
    ['a record the client has not', applied(null, full([])), { kind: 'delta', refs: [{ t: 'book', k: '1' }], gone: [], mark: 'm', topics: [] }, 'The server thinks that the client has book 1.'],
  ] as const)('is refused: %s', (_, before, answer, message) => {
    expect(() => applied(before, answer)).toThrow(new BrokenAnswer(message));
  });
});
