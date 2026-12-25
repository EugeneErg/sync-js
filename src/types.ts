import type { DraftList } from './effects.js';
import type { Many, Repeat } from './selection.js';

/**
 * What a server has, for the types of TypeScript. `npx @eugene-erg/sync` writes it from the schema:
 *
 *     interface Shop {
 *       types: {
 *         book: {
 *           key: { id: number };
 *           version: { revision: number };
 *           fields: { title: string; cost: string | undefined };
 *           one: { author: 'author' };
 *           many: { reviews: { type: 'review'; args: { rating?: number } } };
 *         };
 *       };
 *       reads: { books: { returns: 'book'; list: true; args: { genre?: string } } };
 *       commands: { renameBook: { args: { id: number | string; title: string } }; countBooks: { result: number } };
 *     }
 */
export interface Shape {
  readonly types: Readonly<Record<string, TypeShape>>;
  readonly reads: Readonly<Record<string, ReadShape>>;
  readonly commands?: Readonly<Record<string, CommandShape>>;
}

export interface CommandShape {
  readonly args?: object;
  /** What `done` gives. */
  readonly result?: unknown;
}

export interface TypeShape {
  readonly key: object;
  readonly version?: object;
  readonly fields?: object;
  readonly one?: object;
  readonly many?: object;
}

export interface ReadShape {
  readonly returns: string;
  readonly list?: boolean;
  readonly args?: object;
}

type Any = Readonly<Record<string, never>>;
type Types<S> = S extends { readonly types: infer T } ? T : never;
type TypeOf<S, T> = T extends keyof Types<S> ? Types<S>[T] : never;
/** No names at all: `keyof` of it is never, and of {@link Any} every string. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- exactly this is meant
type Nothing = {};
type Part<Of, Name extends string, Absent = Any> = Of extends Readonly<Record<Name, infer P>> ? P : Absent;
type Fields<S, T> = Part<TypeOf<S, T>, 'fields', Nothing>;
type One<S, T> = Part<TypeOf<S, T>, 'one', Nothing>;
type Manies<S, T> = Part<TypeOf<S, T>, 'many', Nothing>;
type Version<S, T> = TypeOf<S, T> extends { readonly version: infer V } ? V : unknown;

/** "reviews~2" is "reviews" asked for once more. */
type Base<Name> = Name extends `${infer Field}~${string}` ? Field : Name;

/** The type a link of T leads to. */
type Target<S, T, Name> = Base<Name> extends infer N
  ? N extends keyof One<S, T>
    ? One<S, T>[N]
    : N extends keyof Manies<S, T>
      ? Part<Manies<S, T>[N], 'type'>
      : never
  : never;

type ArgumentsOf<S, T, Name> = Base<Name> extends infer N ? (N extends keyof Manies<S, T> ? Part<Manies<S, T>[N], 'args'> : never) : never;

/** What may be chosen for one name of a selection; never, when there is no such field. */
type Choice<S, T, Name, Chosen> = Name extends keyof Fields<S, T>
  ? true
  : [Target<S, T, Name>] extends [never]
    ? never
    : Chosen extends boolean
    ? never
    : Chosen extends Repeat<infer Args>
      ? Repeat<Args & ArgumentsOf<S, T, Name>>
      : Chosen extends Many<infer Inner, infer Args>
        ? Many<Choices<S, Target<S, T, Name>, Inner>, Args & ArgumentsOf<S, T, Name>>
        : Choices<S, Target<S, T, Name>, Chosen>;

/** The selection itself, if everything in it is known. */
export type Choices<S, T, Chosen> = { readonly [Name in keyof Chosen]: Choice<S, T, Name, Chosen[Name]> };

/** A record with the fields that were chosen. */
export type Selected<S, T, Chosen> = Part<TypeOf<S, T>, 'key'> &
  Version<S, T> & {
    /** The key as a text: for the rows of a list on a screen. */
    readonly $key: string;
    /** The user has changed it, and the server has not told of it yet. */
    readonly $pending: boolean;
  } & { readonly [Name in keyof Chosen]: Name extends keyof Fields<S, T> ? Fields<S, T>[Name] : Linked<S, T, Name, Chosen, Chosen[Name]> };

type Linked<S, T, Name, Around, Chosen> = Base<Name> extends keyof Manies<S, T>
  ? readonly Selected<S, Target<S, T, Name>, Inner<Around, Chosen>>[]
  : Selected<S, Target<S, T, Name>, Inner<Around, Chosen>> | null | (Chosen extends Repeat ? undefined : never);

type Inner<Around, Chosen> = Chosen extends Repeat ? Around : Chosen extends Many<infer Select> ? Select : Chosen;

type Reads<S> = S extends { readonly reads: infer R } ? R : never;
export type ReadName<S> = keyof Reads<S> & string;
export type ReadArguments<S, Name extends ReadName<S>> = Part<Reads<S>[Name], 'args'>;
export type Returned<S, Name extends ReadName<S>> = Part<Reads<S>[Name], 'returns'>;
export type ReadData<S, Name extends ReadName<S>, Chosen> = Reads<S>[Name] extends { readonly list: true }
  ? readonly Selected<S, Returned<S, Name>, Chosen>[]
  : Selected<S, Returned<S, Name>, Chosen> | null;

type Commands<S> = S extends { readonly commands: infer C } ? C : never;
export type CommandName<S> = keyof Commands<S> & string;
export type CommandArguments<S, Name extends CommandName<S>> = Part<Commands<S>[Name], 'args'>;
/** Arguments that need not be given when none of them is required. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- nothing at all is what is asked about
export type MaybeNone<A> = {} extends A ? [args?: A] : [args: A];
export type CommandResult<S, Name extends CommandName<S>> = Commands<S>[Name] extends { readonly result: infer R } ? R : null;
export type TypeName<S> = keyof Types<S> & string;

/** What a program may give for the fields of a record: a link is the key of its record. */
type Given<S, T> = { readonly [Name in keyof Fields<S, T>]?: Fields<S, T>[Name] } & { readonly [Name in keyof One<S, T>]?: number | string | null } & {
  readonly [Name in keyof Manies<S, T>]?: readonly (number | string)[];
};

/** The data on the screen, for the effect of a command. See {@link Draft}. */
export interface TypedDraft<S> {
  create<T extends TypeName<S>>(type: T, id: number | string, fields: Given<S, T>): void;
  update<T extends TypeName<S>>(type: T, id: number | string, fields: Given<S, T> | ((old: Partial<Fields<S, T>> & Partial<One<S, T>>) => Given<S, T>)): void;
  remove(type: TypeName<S>, id: number | string): void;
  read<Name extends ReadName<S>>(name: Name, matches?: (args: ReadArguments<S, Name>) => boolean): DraftList;
  list<T extends TypeName<S>>(type: T, id: number | string, field: keyof Manies<S, T> & string, matches?: (args: Readonly<Record<string, unknown>>) => boolean): DraftList;
}

/** What to show at once for a command, by its name. */
export type Effects<S> = { readonly [Name in CommandName<S>]?: (draft: TypedDraft<S>, args: CommandArguments<S, Name>) => void };

/** What a read gives, for the parameters of functions and components: `DataOf<typeof books>`. */
export type DataOf<R> = R extends { readonly state: { readonly data: infer Data } } ? Exclude<Data, undefined> : never;
