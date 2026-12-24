import { readFileSync } from 'node:fs';
import type { Schema } from '../src/index.js';

export type { Shop } from './generated.js';

/** The world of the protocol tests. */
export const schema = JSON.parse(readFileSync(new URL('./protocol/schema.json', import.meta.url), 'utf8')) as Schema;
