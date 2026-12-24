import type { Many, Repeat } from './selection.js';

/**
 * What a server has, for the types of TypeScript. It is written by hand for now:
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
 *     }
 */
export interface Shape {
  readonly types: Readonly<Record<string, TypeShape>>;
  readonly reads: Readonly<Record<string, ReadShape>>;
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
type Part<Of, Name extends string> = Of extends Readonly<Record<Name, infer P>> ? P : Any;
type Fields<S, T> = Part<TypeOf<S, T>, 'fields'>;
type One<S, T> = Part<TypeOf<S, T>, 'one'>;
type Manies<S, T> = Part<TypeOf<S, T>, 'many'>;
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
