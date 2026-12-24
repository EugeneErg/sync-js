import { violations } from './check.js';
import { type Connection, pause, RequestFailure } from './connection.js';
import { entryId } from './content.js';
import type { Applying, Effect } from './effects.js';
import type { Horizon } from './horizon.js';
import { type Ids, isTemporary, randomId, temporaryId, uuid } from './ids.js';
import { areLinked, type KeyArgument, keyArguments, type Role, touched } from './links.js';
import type { CommandsAnswer, Json, Known, Outcome, PortionError, ReadsAnswer, SeenRecord, SentCommand, Violation } from './protocol.js';
import { type Schema, type SchemaCommand, sentArguments, WrongCommand } from './schema.js';

const TOGETHER = 10; // ms: what is done meanwhile goes in one request
const DEFAULT_PACK = 100;

/** The command is not done and will not be: its effect is taken back. */
export class Rejected extends Error {
  override readonly name = 'Rejected';

  /** @param code by which a program knows why: "conflict", "denied", or one of the project */
  constructor(
    readonly code: string,
    message: string,
    readonly violations: readonly Violation[] = [],
  ) {
    super(message);
  }
}

/** A command that a user has given. */
export interface Run<Result> {
  readonly seq: number;
  /** Fails with {@link Rejected}. */
  readonly done: Promise<Result>;
}

export interface WaitingCommand {
  readonly seq: number;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  /** Sent, and nobody knows whether it was done: it can be cancelled no more. */
  readonly isSent: boolean;
  readonly attempts: number;
  /** Why it was not done the last time. */
  readonly error: { readonly code: string; readonly message: string } | null;
}

export interface RejectedCommand {
  readonly seq: number;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly reason: Rejected;
}

export interface QueueState {
  readonly waiting: readonly WaitingCommand[];
  /** What the user has to be told of, until it is dismissed. */
  readonly rejected: readonly RejectedCommand[];
  /** Why nothing is sent until `resume()`: nobody has signed in, or this front is too old. */
  readonly stopped: { readonly code: string; readonly message: string } | null;
}

/** The commands that are not done yet. */
export interface Queue {
  readonly state: QueueState;
  /** @returns what ends it */
  subscribe(listener: (state: QueueState) => void): () => void;
  /** Goes on after the user has signed in. */
  resume(): void;
  /** @returns false when it is too late: the command may be done already */
  cancel(seq: number): boolean;
  /** The user knows of a rejected command. */
  dismiss(seq: number): void;
}

/** What the queue needs of the data on the screen. */
export interface Screen {
  /** The version of a record the user has seen last, and what the data it came with hold. */
  seen(type: string, key: string): { readonly version: Json; readonly horizon: Horizon } | null;
  /** The commands or their outcomes have changed: the effects are to be laid anew. */
  show(): void;
  /** What follows one of the topics, or has one of the records, is to be asked for again. */
  refresh(seqs: readonly number[], topics: ReadonlySet<string>, records: ReadonlySet<string>): void;
  /** Whether all the data, and those on their way, hold the command. */
  holds(seq: number): boolean;
}

class Command {
  isDone = false;
  isSent = false;
  attempts = 0;
  notBefore = 0;
  error: { readonly code: string; readonly message: string } | null = null;
  finish!: (result: Json) => void;
  fail!: (reason: Rejected) => void;
  readonly done: Promise<Json>;

  constructor(
    readonly sent: SentCommand,
    readonly args: Readonly<Record<string, unknown>>,
    readonly keys: readonly KeyArgument[],
    readonly described: SchemaCommand,
  ) {
    this.done = new Promise((finish, fail) => {
      this.finish = finish;
      this.fail = fail;
    });
    this.done.catch(() => undefined); // who does not wait for the end learns of it from the queue
  }

  get seq(): number {
    return this.sent.seq;
  }

  get name(): string {
    return this.sent.name;
  }
}

export class LiveQueue implements Queue {
  private readonly client = randomId();
  private commands: Command[] = [];
  private rejected: readonly RejectedCommand[] = [];
  private stopped: QueueState['stopped'] = null;
  private current: QueueState = Object.freeze({ waiting: [], rejected: [], stopped: null });
  private readonly listeners = new Set<(state: QueueState) => void>();
  private last = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private isSending = false;
  private failures = 0;
  private notBefore = 0;
  /** The last request has failed: before a command is marked as sent, it is asked whether there is a connection. */
  private isUnsure = false;

  constructor(
    private readonly schema: Schema,
    private readonly connection: Connection,
    private readonly ids: Ids,
    private readonly effects: Readonly<Record<string, Effect | undefined>>,
    private readonly screen: Screen,
  ) {}

  get state(): QueueState {
    return this.current;
  }

  /** null when the server does no commands. */
  get known(): Known | null {
    return Object.keys(this.schema.commands ?? {}).length === 0 ? null : { client: this.client, since: this.last, waiting: this.waiting.map(({ seq }) => seq) };
  }

  private get waiting(): Command[] {
    return this.commands.filter(({ isDone }) => !isDone);
  }

  subscribe(listener: (state: QueueState) => void): () => void {
    const own = (state: QueueState): void => { listener(state); };
    this.listeners.add(own);
    own(this.current);

    return () => { this.listeners.delete(own); };
  }

  /** @throws WrongCommand */
  newId(type: string): string {
    const makers = Object.values(this.schema.commands ?? {}).flatMap(({ keys = {} }) => Object.values(keys).filter(({ newKey }) => newKey === type));

    if (makers.length === 0) {
      throw new WrongCommand(`There is no command in the schema that creates a "${type}".`);
    }

    return makers.some(({ fromClient }) => fromClient === true) ? uuid() : temporaryId();
  }

  /** @throws WrongCommand */
  run(name: string, given: Readonly<Record<string, unknown>>): Run<Json> {
    const described = this.schema.commands?.[name];

    if (described === undefined) {
      throw new WrongCommand(`There is no command "${name}" in the schema.`);
    }

    const args = sentArguments(given, described);
    const keys = keyArguments(described, args);
    const seq = ++this.last;
    const wrong = violations(described.args ?? { additionalProperties: false }, args, this.schema.$defs);

    if (wrong.length > 0) {
      const command = new Command({ seq, name, args }, given, keys, described);
      this.reject(command, new Rejected('invalid_args', wrong.map(({ pointer, detail }) => `${pointer}: ${detail}`).join('; '), wrong));

      return { seq, done: command.done };
    }

    const replaced = this.replaced(name, keys, described);
    this.commands = this.commands.filter((one) => one !== replaced);
    const seen = described.anyVersion === true ? [] : this.seen(keys);
    const command = new Command({ seq, name, args, ...(seen.length === 0 ? {} : { seen }) }, given, keys, described);
    this.commands.push(command);

    if (replaced !== null) {
      command.done.then(replaced.finish, replaced.fail);
    }

    this.changed();
    this.wait(TOGETHER);

    return { seq, done: command.done };
  }

  resume(): void {
    this.stopped = null;
    this.changed();
    this.wake();
  }

  /** There is a reason to think that the connection is back. */
  wake(): void {
    this.notBefore = 0;
    this.commands.forEach((command) => { command.notBefore = 0; });
    this.wait(0);
  }

  cancel(seq: number): boolean {
    const command = this.waiting.find((one) => one.seq === seq);

    if (command === undefined || command.isSent) {
      return false;
    }

    this.commands = this.commands.filter((one) => one !== command);
    command.fail(new Rejected('cancelled', 'The command was cancelled.'));
    this.orphan(command);
    this.changed();

    return true;
  }

  dismiss(seq: number): void {
    this.rejected = this.rejected.filter((one) => one.seq !== seq);
    this.changed();
  }

  close(): void {
    clearTimeout(this.timer);
    this.stopped = { code: 'closed', message: 'The client is closed.' };
    this.commands = [];
  }

  /** What to show over data that hold what the horizon tells. */
  applying(horizon: Horizon): readonly Applying[] {
    return this.commands.flatMap(({ seq, name, args, described }) => {
      const effect = this.effects[name];

      return effect === undefined || horizon.has(seq) ? [] : [{ name, args: this.real(args, described), effect }];
    });
  }

  /** The arguments with the keys the server has given meanwhile. */
  real(args: Readonly<Record<string, unknown>>, { keys = {} }: Pick<SchemaCommand, 'keys'>): Readonly<Record<string, unknown>> {
    const real = (key: unknown): unknown => (Array.isArray(key) ? key.map(real) : isTemporary(key) ? this.ids.real(key) : key);

    return Object.fromEntries(Object.entries(args).map(([name, value]) => [name, name in keys ? real(value) : value]));
  }

  /** What has become of the commands, wherever it was learned from. */
  learned(outcomes: readonly Outcome[]): void {
    const seqs: number[] = [];
    const topics = new Set<string>();
    const records = new Set<string>();

    for (const outcome of outcomes) {
      const command = this.waiting.find(({ seq }) => seq === outcome.seq);

      if (command === undefined) {
        continue;
      }

      seqs.push(outcome.seq);

      if (outcome.status === 'done') {
        for (const { type, key, role } of command.keys) {
          const real = outcome.ids[key];

          if (role === 'creates' && real !== undefined) {
            this.ids.add(type, key, real);
          }
        }

        command.isDone = true;
        outcome.topics.forEach((topic) => topics.add(topic));
        command.finish(outcome.result);
      } else {
        this.refuse(command, outcome.error);
      }

      [...touched(command.name, command.keys, this.ids).keys()].forEach((id) => records.add(id));
    }

    if (seqs.length > 0) {
      this.changed();
      this.screen.refresh(seqs, topics, records);
    }
  }

  /** Forgets the commands all the data hold already. */
  forget(): void {
    this.commands = this.commands.filter(({ isDone, seq }) => !isDone || !this.screen.holds(seq));
  }

  private replaced(name: string, keys: readonly KeyArgument[], described: SchemaCommand): Command | null {
    if (described.replaceable !== true) {
      return null;
    }

    const own = touched(name, keys, this.ids);
    const last = this.waiting.findLast((one) => {
      const roles = touched(one.name, one.keys, this.ids);

      return areLinked(roles, own) || areLinked(own, roles);
    });
    const changes = (command: ReadonlyMap<string, Role>): string => [...command].filter(([, role]) => role !== 'mentions').map(([id]) => id).toSorted().join('\n');

    return last?.name === name && !last.isSent && changes(touched(last.name, last.keys, this.ids)) === changes(own) ? last : null;
  }

  private seen(keys: readonly KeyArgument[]): SeenRecord[] {
    return keys
      .filter(({ type, role }) => role === 'changes' && this.schema.types[type]?.version !== undefined)
      .map(({ type, key }) => {
        const id = entryId(type, this.ids.real(key));
        const seen = this.screen.seen(type, this.ids.real(key));
        const own = this.commands.filter((one) => (touched(one.name, one.keys, this.ids).get(id) ?? 'mentions') !== 'mentions' && seen?.horizon.has(one.seq) !== true);

        return { t: type, k: key, version: seen?.version ?? null, own: own.map(({ seq }) => seq) };
      });
  }

  private wait(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.go(); }, ms);
  }

  private async go(): Promise<void> {
    if (this.isSending || this.stopped !== null || this.waiting.length === 0) {
      return;
    }

    const now = Date.now();
    const pack = now < this.notBefore ? [] : this.ready(now);

    if (pack.length === 0) {
      this.wait(Math.max(this.notBefore, Math.min(...this.waiting.map(({ notBefore }) => notBefore))) - now);

      return;
    }

    this.isSending = true;

    try {
      if (this.isUnsure) {
        // commands that never went stay free to be cancelled
        const { outcomes } = await this.connection.post<ReadsAnswer>('/read', { ...this.known, reads: {} }, 'reads');
        this.isUnsure = false;
        this.learned(outcomes ?? []);
        await this.send(pack.filter((command) => this.waiting.includes(command)));
      } else {
        await this.send(pack);
      }

      this.failures = 0;
    } catch (failure) {
      this.failed(failure as RequestFailure);
    }

    this.isSending = false;
    this.changed();
    this.wait(0);
  }

  /** Those whose time has come, in the order of the numbers; who depends on a waiting one waits too. */
  private ready(now: number): Command[] {
    const held: ReadonlyMap<string, Role>[] = [];
    const ready: Command[] = [];

    for (const command of this.waiting) {
      const own = touched(command.name, command.keys, this.ids);

      if (command.notBefore > now || held.some((one) => areLinked(one, own))) {
        held.push(own);
      } else {
        ready.push(command);
      }
    }

    return ready.slice(0, this.schema.limits.commands ?? DEFAULT_PACK);
  }

  /** @throws RequestFailure */
  private async send(pack: readonly Command[]): Promise<void> {
    if (pack.length === 0) {
      return;
    }

    pack.forEach((command) => { command.isSent = true; });
    let answer: CommandsAnswer;

    try {
      answer = await this.connection.post<CommandsAnswer>('/commands', { client: this.client, commands: pack.map(({ sent }) => sent) }, 'outcomes');
    } catch (failure) {
      const { status, code, message } = failure as RequestFailure;

      if ((status !== 400 || code !== 'malformed') && status !== 413) {
        throw failure;
      }

      if (pack.length === 1) {
        pack.forEach((command) => { this.refuse(command, { code, detail: message }); });
      } else {
        const half = Math.ceil(pack.length / 2);
        await this.send(pack.slice(0, half));
        await this.send(pack.slice(half));
      }

      return;
    }

    const failed = new Map(answer.failed.map(({ seq, error }) => [seq, error]));
    this.learned(answer.outcomes);

    for (const command of pack.filter((one) => this.waiting.includes(one))) {
      const error = failed.get(command.seq) ?? { code: 'at_work', detail: 'The server has not finished it yet.' };

      if (error.code === 'unresolved_id' && !this.waiting.some((one) => isCreator(one, command))) {
        this.refuse(command, { code: 'dependency_failed', detail: error.detail });
      } else {
        command.error = { code: error.code, message: error.detail };
        command.notBefore = Date.now() + pause(command.attempts++);
      }
    }
  }

  private failed(failure: RequestFailure): void {
    const { code, message, after } = failure;

    if (!failure.isPassing) {
      this.stopped = { code, message };

      return;
    }

    this.isUnsure = true;
    this.notBefore = Date.now() + Math.max(pause(this.failures++), after ?? 0);
    this.waiting.forEach((command) => { command.error = { code, message }; });
  }

  private refuse(command: Command, { code, detail, errors }: PortionError): void {
    this.commands = this.commands.filter((one) => one !== command);
    this.reject(command, new Rejected(code, detail, errors));
    this.orphan(command);
  }

  private reject(command: Command, reason: Rejected): void {
    this.rejected = [...this.rejected, Object.freeze({ seq: command.seq, name: command.name, args: command.args, reason })];
    command.fail(reason);
    this.changed();
  }

  /** Nobody will create what the others need. */
  private orphan(creator: Command): void {
    for (const command of this.waiting) {
      if (isCreator(creator, command) && this.commands.includes(command)) {
        this.refuse(command, { code: 'dependency_failed', detail: `The command "${creator.name}" that was to create the record is not done.` });
      }
    }
  }

  private changed(): void {
    this.current = Object.freeze({
      waiting: Object.freeze(this.waiting.map(({ seq, name, args, isSent, attempts, error }) => Object.freeze({ seq, name, args, isSent, attempts, error }))),
      rejected: this.rejected,
      stopped: this.stopped,
    });
    this.screen.show();
    [...this.listeners].forEach((listener) => { listener(this.current); });
  }
}

/** Whether the second needs a record the first creates. */
function isCreator(first: Command, second: Command): boolean {
  const created = first.keys.filter(({ role }) => role === 'creates').map(({ key }) => key);

  return first !== second && second.keys.some(({ key, role }) => role !== 'creates' && created.includes(key));
}
