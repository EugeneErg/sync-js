import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import type { Schema } from '../src/index.js';
import { typescript } from '../src/typescript.js';
import { schema } from './shop.js';

const nothing: Schema = { protocol: 1, types: {}, reads: {}, limits: { page: 200 } };
const generated = new URL('./generated.ts', import.meta.url).pathname;
const source = new URL('./protocol/schema.json', import.meta.url).pathname;

/** The type of a value by its rules. */
const written = (rules: unknown, definitions: Record<string, unknown> = {}): string => {
  const text = typescript({ ...nothing, types: { a: { key: { name: 'id', type: 'string' }, fields: { x: { schema: rules } } } }, $defs: definitions }, 'Server');

  return /fields: \{ readonly x: (.*) \};\n/.exec(text)?.[1] ?? text;
};
const mistakes = (text: string): string[] => ts.transpileModule(text, { reportDiagnostics: true, compilerOptions: { module: ts.ModuleKind.ESNext } }).diagnostics?.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, '\n')) ?? [];

describe('the types of a server', () => {
  it('are those the other tests work with', async () => {
    expect(typescript(schema, 'Shop')).toBe(await readFile(generated, 'utf8'));
  });

  it.each<[unknown, string]>([
    [true, 'unknown'],
    [{}, 'unknown'],
    [undefined, 'unknown'],
    [false, 'never'],
    [{ type: 'string', maxLength: 5, format: 'date' }, 'string'],
    [{ type: ['integer', 'number', 'null'] }, 'number | null'],
    [{ type: 'boolean' }, 'boolean'],
    [{ type: 'of the future' }, 'unknown'],
    [{ enum: ['a', "it's", '"', 1, true, null] }, `'a' | 'it\\'s' | '"' | 1 | true | null`],
    [{ enum: [{ a: 1 }, 'b'] }, 'unknown'],
    [{ enum: [] }, 'never'],
    [{ const: 'a' }, "'a'"],
    [{ anyOf: [{ type: 'string' }, { type: 'null' }, { type: 'string' }] }, 'string | null'],
    [{ oneOf: [{ type: 'string' }, true] }, 'unknown'],
    [{ allOf: [{ type: ['string', 'null'] }, { type: 'string' }] }, '(string | null) & string'],
    [{ type: 'array', items: { type: 'integer' } }, 'readonly number[]'],
    [{ type: 'array', items: { type: ['integer', 'null'] } }, 'readonly (number | null)[]'],
    [{ type: 'array' }, 'readonly unknown[]'],
    [{ type: 'array', prefixItems: [{ type: 'integer' }, { type: 'string' }] }, 'readonly [number, string]'],
    [{ type: 'object' }, 'Readonly<Record<string, unknown>>'],
    [{ type: 'object', additionalProperties: { type: 'integer' } }, 'Readonly<Record<string, number>>'],
    [{ type: 'object', properties: {} }, 'object'],
    [{ type: 'object', properties: { 'a-b': { type: 'integer' } } }, "{ readonly 'a-b'?: number }"],
    [{ type: 'object', properties: { a: { type: 'integer' } }, required: ['a'] }, '{ readonly a: number }'],
    [{ $ref: '#/$defs/Elsewhere' }, 'unknown'],
  ])('%j is %s', (rules, expected) => {
    expect(written(rules)).toBe(expected);
  });

  it('may be of a server that has nothing yet', () => {
    expect(typescript(nothing, 'Server')).toContain('export interface Server {\n  types: object;\n  reads: object;\n  commands: object;\n}\n');
  });

  it('gives a name to every definition', () => {
    const text = typescript({ ...nothing, $defs: { Server: true, 'App\\Money': { type: 'string' }, AppMoney: { $ref: '#/$defs/App%5CMoney' }, 'a/b': { $ref: '#/$defs/a~1b' }, '3d': { type: 'integer' } } }, 'Server');

    expect(text.match(/^export type .*$/gm)).toEqual(['export type Server_ = unknown;', 'export type AppMoney = string;', 'export type AppMoney_ = AppMoney;', 'export type AB = AB;', 'export type _3d = number;']);
  });

  it('have the words of the server', () => {
    const text = typescript({
      ...nothing,
      types: {
        book: {
          key: { name: 'id', type: 'integer' },
          description: 'A book */ of the shop.',
          fields: {
            title: { schema: { type: 'string' }, description: 'As on the cover.', deprecated: true },
            author: { one: 'author', description: 'Who wrote it.' },
            reviews: { many: 'review', description: 'What is said.\nNot by all.', args: { properties: { rating: { type: 'integer', description: 'From 1.' } } } },
          },
        },
      },
      reads: { books: { returns: 'book', list: true, deprecated: true } },
      commands: { buy: { description: 'Buys.', rejects: { no_money: 'There is not enough.' } } },
      $defs: { Money: { type: 'string', description: 'How much.' } },
    } as Schema, 'Server');

    expect(mistakes(text)).toEqual([]);
    expect(text).toBe(`// Made by @eugene-erg/sync from the schema of the server: change that, and not this.

/** How much. */
export type Money = string;

/** What the server has. */
export interface Server {
  types: {
    /** A book *\\/ of the shop. */
    book: {
      key: { readonly id: number };
      fields: {
        /**
         * As on the cover.
         * @deprecated
         */
        readonly title: string;
      };
      one: {
        /** Who wrote it. */
        author: 'author';
      };
      many: {
        /**
         * What is said.
         * Not by all.
         */
        reviews: {
          type: 'review';
          args: {
            /** From 1. */
            readonly rating?: number;
          };
        };
      };
    };
  };
  reads: {
    /** @deprecated */
    books: {
      returns: 'book';
      list: true;
    };
  };
  commands: {
    /**
     * Buys.
     * May be refused:
     * - \`no_money\`: There is not enough.
     */
    buy: object;
  };
}
`);
  });
});

describe('sync-types', () => {
  const run = async (...args: string[]): Promise<[number, string]> => {
    let said = '';
    const code = await main(args, (text) => { said += text; });

    return [code, said];
  };
  const place = async (): Promise<string> => join(await mkdtemp(join(tmpdir(), 'sync-')), 'server.ts');

  afterEach(() => { process.exitCode = undefined; });

  it('writes the file, and only when there is something to write', async () => {
    const to = await place();
    expect(await run(source, to, '--name', 'Shop')).toEqual([0, `${to} is written.\n`]);
    expect(await readFile(to, 'utf8')).toBe(await readFile(generated, 'utf8'));
    const { mtimeMs } = await stat(to);
    expect(await run(source, to, '--name', 'Shop')).toEqual([0, `${to} has not changed.\n`]);

    expect((await stat(to)).mtimeMs).toBe(mtimeMs);
  });

  it('tells whether the file is behind the schema', async () => {
    const to = await place();
    expect(await run(source, to, '--check')).toEqual([1, `${to} is behind the schema: run npx @eugene-erg/sync.\n`]);
    await run(source, to);

    expect(await run(source, to, '--check')).toEqual([0, `${to} agrees with the schema.\n`]);
  });

  it('tells what is wrong', async () => {
    const other = await place();
    await writeFile(other, '{"protocol":2}');

    expect((await run('--help'))[1]).toContain('npx @eugene-erg/sync [sync.schema.json]');
    expect(await run('--name', 'a b')).toEqual([2, '"a b" cannot be a name in TypeScript.\n']);
    expect(await run(other)).toEqual([2, `"${other}" is not a schema of the protocol 1.\n`]);
    expect((await run('nowhere.json'))[1]).toContain('ENOENT');
    expect((await run('--what'))[0]).toBe(2);
  });

  it('is a program', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const { argv } = process;
    process.argv = ['node', 'sync-types', source, generated, '--name', 'Shop', '--check'];
    await import('../src/bin.js');
    process.argv = argv;

    expect(write).toHaveBeenCalledWith(`${generated} agrees with the schema.\n`);
    expect(process.exitCode).toBe(0);
    write.mockRestore();
  });
});
