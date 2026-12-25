import type { Schema, SchemaArguments, SchemaField, SchemaKey } from './schema.js';

type Rules = Readonly<Record<string, unknown>>;

interface Notes {
  readonly description?: string;
  readonly deprecated?: boolean;
}

/** What is written of a member besides its type. */
interface Member {
  readonly name: string;
  readonly type: string;
  readonly isOptional?: boolean;
  readonly notes?: readonly string[];
}

/** The types of TypeScript for what a server has: the text of a file. */
export function typescript(schema: Schema, name: string): string {
  return new Written(schema, name).text();
}

class Written {
  /** The names in the file by the names in "$defs". */
  private readonly names = new Map<string, string>();

  constructor(
    private readonly schema: Schema,
    private readonly name: string,
  ) {
    const taken = new Set([name]);

    for (const one of Object.keys(schema.$defs ?? {})) {
      const parts = one.split(/[^A-Za-z0-9$]+/).map((part) => part.charAt(0).toUpperCase() + part.slice(1));
      let own = parts.join('').replace(/^(?=\d|$)/, '_');

      while (taken.has(own)) {
        own += '_';
      }

      taken.add(own);
      this.names.set(one, own);
    }
  }

  text(): string {
    const { types, reads, commands = {} } = this.schema;
    const definitions = Object.entries(this.schema.$defs ?? {}).map(([one, rules]) => `${comment(notes(rules), '')}export type ${this.names.get(one) as string} = ${this.type(rules, '')};\n`);
    const server = plan([
      { name: 'types', type: plan(Object.entries(types).map(([one, type]) => ({ name: one, type: this.record(type), notes: notes(type) })), '  ') },
      { name: 'reads', type: plan(Object.entries(reads).map(([one, read]) => ({ name: one, type: this.read(read), notes: notes(read) })), '  ') },
      { name: 'commands', type: plan(Object.entries(commands).map(([one, command]) => ({ name: one, type: this.command(command), notes: [...notes(command), ...reasons(command.rejects ?? {})] })), '  ') },
    ], '');

    return ['// Made by @eugene-erg/sync from the schema of the server: change that, and not this.\n', ...definitions, `/** What the server has. */\nexport interface ${this.name} ${server}\n`].join('\n');
  }

  private record({ key, version, fields }: Schema['types'][string]): string {
    const inside = '      ';
    const entries = Object.entries(fields);
    const values = entries.filter(([, field]) => field.one === undefined && field.many === undefined);
    const parts: (Member & { readonly isEmpty?: boolean })[] = [
      { name: 'key', type: object([{ name: key.name, type: key.type === 'integer' ? 'number' : 'string' }], inside) },
      { name: 'version', type: object(version === undefined ? [] : [{ name: version.name, type: this.type(version.schema, inside) }], inside), isEmpty: version === undefined },
      { name: 'fields', type: object(values.map(([name, field]) => ({ name, type: this.type(field.schema, `${inside}  `) + (field.hidden === true ? ' | undefined' : ''), notes: notes(field) })), inside), isEmpty: values.length === 0 },
      ...this.links(entries, inside),
    ];

    return plan(parts.filter(({ isEmpty }) => isEmpty !== true), '    ');
  }

  private links(entries: readonly (readonly [string, SchemaField])[], inside: string): (Member & { readonly isEmpty: boolean })[] {
    const ones = entries.flatMap(([name, field]) => (field.one === undefined ? [] : [{ name, type: quoted(field.one), notes: notes(field) }]));
    const manies = entries.flatMap(([name, field]) => (field.many === undefined
      ? []
      : [{ name, type: plan([{ name: 'type', type: quoted(field.many) }, ...this.args(field, `${inside}    `)], `${inside}  `), notes: notes(field) }]));

    return [{ name: 'one', type: plan(ones, inside), isEmpty: ones.length === 0 }, { name: 'many', type: plan(manies, inside), isEmpty: manies.length === 0 }];
  }

  private read(read: Schema['reads'][string]): string {
    return plan([{ name: 'returns', type: quoted(read.returns) }, ...(read.list === true ? [{ name: 'list', type: 'true' }] : []), ...this.args(read, '      ')], '    ');
  }

  private command(command: NonNullable<Schema['commands']>[string]): string {
    return plan([...this.args(command, '      ', command.files), ...(command.result === undefined ? [] : [{ name: 'result', type: this.type(command.result, '      ') }])], '    ');
  }

  private args({ args, keys = {} }: SchemaArguments, indent: string, files: readonly string[] = []): Member[] {
    const { properties = {}, required = [] } = (args ?? {}) as { readonly properties?: Rules; readonly required?: readonly string[] };
    const members = Object.entries(properties).map(([name, rules]) => ({
      name,
      type: keys[name] === undefined ? this.type(rules, `${indent}  `) : this.key(keys[name], rules),
      isOptional: !required.includes(name),
      notes: [...notes(rules), ...(files.includes(name) ? ['A file: what `sync.file()` gives.'] : [])],
    }));

    return members.length === 0 ? [] : [{ name: 'args', type: object(members, indent) }];
  }

  /** A key goes as a text, but a program has it as it is in a record; a new one is always a text. */
  private key({ keyOf, newKey }: SchemaKey, rules: unknown): string {
    const { type } = rules as { readonly type?: string | readonly string[] };
    const ways = [type].flat();
    const key = newKey === undefined && this.schema.types[keyOf as string]?.key.type === 'integer' ? 'number | string' : 'string';

    return (ways.includes('array') ? list(key) : key) + (ways.includes('null') ? ' | null' : '');
  }

  /** What JSON Schema says beyond the words of TypeScript is passed over. */
  private type(rules: unknown, indent: string): string {
    if (rules === false) {
      return 'never';
    }

    if (typeof rules !== 'object' || rules === null) {
      return 'unknown';
    }

    const { $ref: reference, enum: values, const: only, anyOf, oneOf, allOf, type } = rules as {
      readonly $ref?: string;
      readonly enum?: readonly unknown[];
      readonly const?: unknown;
      readonly anyOf?: readonly unknown[];
      readonly oneOf?: readonly unknown[];
      readonly allOf?: readonly unknown[];
      readonly type?: string | readonly string[];
    };

    if (reference !== undefined) {
      return this.names.get(decodeURIComponent(reference.replace('#/$defs/', '')).replaceAll('~1', '/').replaceAll('~0', '~')) ?? 'unknown';
    }

    if (values !== undefined) {
      return union(values.map((value) => literal(value)));
    }

    if (only !== undefined) {
      return literal(only);
    }

    const ways = anyOf ?? oneOf;

    if (ways !== undefined) {
      return union(ways.map((way) => this.type(way, indent)));
    }

    if (allOf !== undefined) {
      return allOf.map((part) => grouped(this.type(part, indent))).join(' & ');
    }

    return type === undefined ? 'unknown' : union([type].flat().map((one) => this.plain(one, rules as Rules, indent)));
  }

  private plain(type: string, { items, prefixItems, properties, required = [], additionalProperties }: Rules, indent: string): string {
    switch (type) {
      case 'string':
      case 'boolean':
      case 'null':
        return type;
      case 'integer':
      case 'number':
        return 'number';
      case 'array':
        return prefixItems === undefined ? list(this.type(items, indent)) : `readonly [${(prefixItems as readonly unknown[]).map((one) => this.type(one, indent)).join(', ')}]`;
      case 'object':
        return properties === undefined
          ? `Readonly<Record<string, ${this.type(additionalProperties, indent)}>>`
          : object(Object.entries(properties as Rules).map(([name, one]) => ({ name, type: this.type(one, `${indent}  `), isOptional: !(required as readonly string[]).includes(name), notes: notes(one) })), indent);
      default:
        return 'unknown';
    }
  }
}

/** The skeleton of the interface; for the values see {@link object}. */
function plan(members: readonly Member[], indent: string): string {
  return object(members, indent, '');
}

function object(members: readonly Member[], indent: string, word = 'readonly '): string {
  const [only] = members;

  if (only === undefined) {
    return 'object';
  }

  const inside = `${indent}  `;
  const written = ({ name, type, isOptional = false }: Member): string => `${word}${/^[A-Za-z_$][\w$]*$/.test(name) ? name : quoted(name)}${isOptional ? '?' : ''}: ${type}`;

  if (members.length === 1 && !only.type.includes('\n') && (only.notes ?? []).length === 0) {
    return `{ ${written(only)} }`;
  }

  return `{\n${members.map((member) => `${comment(member.notes ?? [], inside)}${inside}${written(member)};\n`).join('')}${indent}}`;
}

/** Without repeats; what is anything makes the rest needless. */
function union(ways: readonly string[]): string {
  return ways.includes('unknown') ? 'unknown' : [...new Set(ways)].join(' | ') || 'never';
}

function list(type: string): string {
  return `readonly ${grouped(type)}[]`;
}

function grouped(type: string): string {
  return /^\w+$/.test(type) ? type : `(${type})`;
}

function literal(value: unknown): string {
  return typeof value === 'string' ? quoted(value) : typeof value === 'object' && value !== null ? 'unknown' : String(value);
}

function quoted(text: string): string {
  return `'${JSON.stringify(text).slice(1, -1).replaceAll('\\"', '"').replaceAll("'", "\\'")}'`;
}

function notes(rules: unknown): string[] {
  const { description, deprecated } = rules as Notes; // true has none of them

  return [...(description === undefined ? [] : [description]), ...(deprecated === true ? ['@deprecated'] : [])];
}

function reasons(rejects: Readonly<Record<string, string>>): string[] {
  const all = Object.entries(rejects);

  return all.length === 0 ? [] : ['May be refused:', ...all.map(([code, meaning]) => `- \`${code}\`: ${meaning}`)];
}

function comment(said: readonly string[], indent: string): string {
  const lines = said.flatMap((one) => one.replaceAll('*/', '*\\/').split('\n'));

  return lines.length === 0 ? '' : lines.length === 1 ? `${indent}/** ${lines[0] as string} */\n` : `${indent}/**\n${lines.map((line) => `${indent} * ${line}\n`).join('')}${indent} */\n`;
}
