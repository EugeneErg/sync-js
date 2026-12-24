import { describe, expect, it } from 'vitest';
import { violations } from '../src/check.js';

const text = (rules: unknown, value: unknown): string[] => violations(rules, value, { Money: { type: 'object', required: ['amount'] } }).map(({ pointer, code, detail }) => `${pointer} ${code}: ${detail}`);

describe('the rules of the schema', () => {
  it.each<[unknown, unknown]>([
    [true, 1],
    [undefined, 1],
    [{}, null],
    [{ type: 'string', minLength: 1, maxLength: 2, pattern: '^.+$' }, '😀😀'],
    [{ type: ['integer', 'null'], minimum: 1, maximum: 1 }, 1],
    [{ type: ['integer', 'null'], minimum: 1 }, null],
    [{ type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 }, 0.5],
    [{ type: 'boolean' }, false],
    [{ enum: ['a', null] }, null],
    [{ anyOf: [{ type: 'string' }, { type: 'null' }] }, null],
    [{ anyOf: [] }, 1],
    [{ type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 2 }, [1, 2]],
    [{ type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false }, { a: 'x', b: undefined }],
    [{ type: 'object' }, { any: 1 }],
    [{ $ref: '#/$defs/Money' }, { amount: '1' }],
    [{ type: 'date of the future', newRule: 5 }, 'a'],
    [{ pattern: '(' }, 'a'],
  ])('%j takes %j', (rules, value) => {
    expect(text(rules, value)).toEqual([]);
  });

  it.each<[unknown, unknown, string[]]>([
    [false, 1, [' unknown: It must not be here.']],
    [{ type: 'string', minLength: 5 }, 1, [' type: It must be of type string.']],
    [{ type: ['integer', 'null'] }, 1.5, [' type: It must be of type integer or null.']],
    [{ type: 'object' }, [], [' type: It must be of type object.']],
    [{ type: 'array' }, {}, [' type: It must be of type array.']],
    [{ enum: ['a', 'b'] }, 'c', [' enum: It must be one of: a, b.']],
    [{ anyOf: [{ type: 'string', maxLength: 1, pattern: 'x' }, { type: 'null' }] }, 'ab', [' type: It must be of type null.']],
    [{ minLength: 2 }, '😀', [' minLength: It must have at least 2 characters.']],
    [{ maxLength: 1, pattern: '^a' }, 'bb', [' maxLength: It must have at most 1 characters.', ' pattern: It is written in a wrong way.']],
    [{ minimum: 1 }, 0, [' minimum: It must be at least 1.']],
    [{ maximum: 1 }, 2, [' maximum: It must be at most 1.']],
    [{ exclusiveMinimum: 1 }, 1, [' exclusiveMinimum: It must be more than 1.']],
    [{ exclusiveMaximum: 1 }, 1, [' exclusiveMaximum: It must be less than 1.']],
    [{ minItems: 1 }, [], [' minItems: There must be at least 1 of them.']],
    [{ maxItems: 1, items: { type: 'string' } }, ['a', 1], [' maxItems: There must be at most 1 of them.', '/1 type: It must be of type string.']],
    [{ properties: { a: { type: 'string' } }, required: ['b/c'], additionalProperties: false }, { a: 1, 'd~e': 2 }, ['/b~1c required: It is required.', '/a type: It must be of type string.', '/d~0e unknown: It must not be here.']],
    [{ $ref: '#/$defs/Money' }, {}, ['/amount required: It is required.']],
  ])('%j does not take %j', (rules, value, expected) => {
    expect(text(rules, value)).toEqual(expected);
  });
});
