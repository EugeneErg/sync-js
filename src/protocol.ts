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

/** What the client knows of its commands when it asks for data. */
export interface Known {
  readonly client: string;
  /** The last command it has given a number to. */
  readonly since: number;
  /** Those up to it whose outcome it does not know. */
  readonly waiting: readonly number[];
}

export interface SeenRecord {
  readonly t: string;
  readonly k: string;
  readonly version: Json;
  /** The commands of this client the version does not hold yet. */
  readonly own: readonly number[];
}

export interface SentCommand {
  readonly seq: number;
  readonly name: string;
  readonly args: Readonly<Record<string, Json>>;
  readonly seen?: readonly SeenRecord[];
}

export type Outcome =
  | { readonly seq: number; readonly status: 'done'; readonly ids: Readonly<Record<string, string>>; readonly result: Json; readonly topics: readonly string[] }
  | { readonly seq: number; readonly status: 'rejected'; readonly error: PortionError };

/** A newer server may tell of a command in a way that is not known here. Then its end is not known either: it is still at work. */
export function ended(outcomes: readonly Outcome[] | null | undefined): readonly Outcome[] {
  return (outcomes ?? []).filter(({ status }) => ['done', 'rejected'].includes(status));
}

export interface CommandsAnswer {
  readonly outcomes: readonly Outcome[];
  readonly failed: readonly { readonly seq: number; readonly error: PortionError }[];
}

export interface ReadsAnswer {
  readonly outcomes?: readonly Outcome[] | null;
  readonly reads: Readonly<Record<string, PortionAnswer>>;
}
