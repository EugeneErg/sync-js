import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { PROTOCOL } from './protocol.js';
import type { Schema } from './schema.js';
import { typescript } from './typescript.js';

const HELP = `Writes the types of TypeScript for what a server of sync has.

  npx @eugene-erg/sync [sync.schema.json] [sync.ts] [--name Server] [--check]

  --name   how to call the interface
  --check  writes nothing, and fails when the file is behind the schema
`;

/** @returns the code to end with */
export async function main(given: readonly string[], say: (text: string) => void): Promise<number> {
  try {
    const { values, positionals } = parseArgs({ args: [...given], allowPositionals: true, options: { name: { type: 'string', default: 'Server' }, check: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h', default: false } } });
    const [from = 'sync.schema.json', to = 'sync.ts'] = positionals;

    if (values.help) {
      say(HELP);

      return 0;
    }

    if (!/^[A-Za-z_$][\w$]*$/.test(values.name)) {
      throw new Error(`"${values.name}" cannot be a name in TypeScript.`);
    }

    const schema = JSON.parse(await readFile(from, 'utf8')) as Partial<Schema>;

    if (String(schema.protocol) !== PROTOCOL || schema.types === undefined || schema.reads === undefined) {
      throw new Error(`"${from}" is not a schema of the protocol ${PROTOCOL}.`);
    }

    const text = typescript(schema as Schema, values.name);
    const isFresh = (await readFile(to, 'utf8').catch(() => null)) === text;

    if (values.check) {
      say(isFresh ? `${to} agrees with the schema.\n` : `${to} is behind the schema: run npx @eugene-erg/sync.\n`);

      return isFresh ? 0 : 1;
    }

    if (!isFresh) {
      await writeFile(to, text);
    }

    say(`${to} ${isFresh ? 'has not changed' : 'is written'}.\n`);

    return 0;
  } catch (error) {
    say(`${(error as Error).message}\n`);

    return 2;
  }
}
