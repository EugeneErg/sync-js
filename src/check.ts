import type { Violation } from './protocol.js';

type Rules = Readonly<Record<string, unknown>>;

const TYPES: Readonly<Record<string, (value: unknown) => boolean>> = {
  null: (value) => value === null,
  boolean: (value) => typeof value === 'boolean',
  integer: (value) => Number.isInteger(value),
  number: (value) => typeof value === 'number',
  string: (value) => typeof value === 'string',
  array: (value) => Array.isArray(value),
  object: isObject,
};

/**
 * What of the arguments breaks the rules of the schema. It tells the user of a mistake now, and not when he has gone; the
 * last word is of the server, so a rule that is not known here is passed over.
 */
export function violations(rules: unknown, value: unknown, definitions: Rules = {}, pointer = ''): readonly Violation[] {
  if (rules === false) {
    return [{ pointer, code: 'unknown', detail: 'It must not be here.' }];
  }

  if (!isObject(rules)) {
    return [];
  }

  const found: Violation[] = [];
  const wrong = (code: string, detail: string): void => { found.push({ pointer, code, detail }); };
  const { $ref: reference, type, enum: choices, anyOf: ways } = rules;

  if (typeof reference === 'string') {
    found.push(...violations(definitions[reference.replace('#/$defs/', '')], value, definitions, pointer));
  }

  const types = (type === undefined ? [] : [type].flat()) as string[];

  if (types.length > 0 && !types.some((name) => TYPES[name]?.(value) ?? true)) {
    wrong('type', `It must be of type ${types.join(' or ')}.`);

    return found; // the other rules are of another type
  }

  if (Array.isArray(choices) && !choices.includes(value)) {
    wrong('enum', `It must be one of: ${choices.join(', ')}.`);
  }

  if (Array.isArray(ways) && ways.length > 0) {
    const tried = ways.map((way) => violations(way, value, definitions, pointer));

    if (!tried.some((one) => one.length === 0)) {
      found.push(...(tried.toSorted((one, another) => one.length - another.length)[0] as Violation[]));
    }
  }

  if (typeof value === 'string') {
    const length = Array.from(value).length;
    limits(rules, 'Length', length, (code, limit, word) => { wrong(code, `It must have ${word} ${String(limit)} characters.`); });

    if (typeof rules.pattern === 'string' && !matches(rules.pattern, value)) {
      wrong('pattern', 'It is written in a wrong way.');
    }
  }

  if (typeof value === 'number') {
    limits(rules, 'imum', value, (code, limit, word) => { wrong(code, `It must be ${word} ${String(limit)}.`); });

    if (typeof rules.exclusiveMinimum === 'number' && value <= rules.exclusiveMinimum) {
      wrong('exclusiveMinimum', `It must be more than ${String(rules.exclusiveMinimum)}.`);
    }

    if (typeof rules.exclusiveMaximum === 'number' && value >= rules.exclusiveMaximum) {
      wrong('exclusiveMaximum', `It must be less than ${String(rules.exclusiveMaximum)}.`);
    }
  }

  if (Array.isArray(value)) {
    limits(rules, 'Items', value.length, (code, limit, word) => { wrong(code, `There must be ${word} ${String(limit)} of them.`); });
    value.forEach((one, index) => { found.push(...violations(rules.items, one, definitions, `${pointer}/${String(index)}`)); });
  }

  if (isObject(value)) {
    found.push(...fields(rules, value, definitions, pointer));
  }

  return found;
}

function fields(rules: Rules, value: Rules, definitions: Rules, pointer: string): Violation[] {
  const found: Violation[] = [];
  const properties = isObject(rules.properties) ? rules.properties : {};

  for (const name of Array.isArray(rules.required) ? (rules.required as string[]) : []) {
    if (value[name] === undefined) {
      found.push({ pointer: `${pointer}/${escaped(name)}`, code: 'required', detail: 'It is required.' });
    }
  }

  for (const [name, one] of Object.entries(value)) {
    if (one !== undefined) {
      found.push(...violations(name in properties ? properties[name] : rules.additionalProperties, one, definitions, `${pointer}/${escaped(name)}`));
    }
  }

  return found;
}

function limits(rules: Rules, of: string, value: number, wrong: (code: string, limit: number, word: string) => void): void {
  const [least, most] = [rules[`min${of}`], rules[`max${of}`]];

  if (typeof least === 'number' && value < least) {
    wrong(`min${of}`, least, 'at least');
  }

  if (typeof most === 'number' && value > most) {
    wrong(`max${of}`, most, 'at most');
  }
}

/** A pattern this browser does not understand is a rule that is not known here. */
function matches(pattern: string, value: string): boolean {
  try {
    return new RegExp(pattern, 'u').test(value);
  } catch {
    return true;
  }
}

function escaped(name: string): string {
  return name.replaceAll('~', '~0').replaceAll('/', '~1');
}

function isObject(value: unknown): value is Rules {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
