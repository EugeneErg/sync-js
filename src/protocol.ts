// What goes over the network: https://eugeneerg.github.io/docs/standards/sync/reading

export const PROTOCOL = '1';

export type Json = null | boolean | number | string | readonly Json[] | { readonly [name: string]: Json };

/** The bounds of a part of a list. A cursor is made by the server and kept as it is. */
export interface Page {
  readonly size: number;
  readonly after?: string;
  readonly until?: string;
}

/** A field of a selection: a value, or a link with a selection of its own. */
export type Selected =
  | true
  | {
      readonly field?: string;
      readonly args?: Readonly<Record<string, Json>>;
      readonly page?: Page;
      readonly select?: Readonly<Record<string, Selected>>;
      readonly repeat?: number;
    };

export interface AskedPortion {
  readonly name: string;
  readonly args?: Readonly<Record<string, Json>>;
  readonly select: Readonly<Record<string, Selected>>;
  readonly page?: Page;
  readonly mark?: string | null;
}

/** A record, new, changed or the same as before; without a type, a value met more than once. */
export interface SentRecord {
  readonly t?: string;
  readonly k?: string;
  readonly v?: Json;
  readonly x?: readonly string[];
}

interface Tail {
  readonly mark: string | null;
  readonly topics: readonly string[];
  readonly end?: string | null;
  readonly more?: boolean;
}

export interface FullAnswer extends Tail {
  readonly kind: 'full';
  readonly root: Json;
  readonly refs: readonly SentRecord[];
}

export interface DeltaAnswer extends Tail {
  readonly kind: 'delta';
  readonly root?: Json;
  readonly refs: readonly SentRecord[];
  readonly gone: readonly (readonly [string, string])[];
}

export interface SameAnswer {
  readonly kind: 'same';
  readonly mark: string | null;
}

/** What is wrong with one argument. */
export interface Violation {
  readonly pointer: string;
  readonly code: string;
  readonly detail: string;
}

export interface PortionError {
  readonly code: string;
  readonly detail: string;
  readonly errors?: readonly Violation[];
}

export interface ErrorAnswer {
  readonly kind: 'error';
  readonly error: PortionError;
}

export type PortionAnswer = FullAnswer | DeltaAnswer | SameAnswer | ErrorAnswer;
