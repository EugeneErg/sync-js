import { violations } from './check.js';
import { type Connection, pause, RequestFailure } from './connection.js';
import { entryId } from './content.js';
import type { Applying, Effect } from './effects.js';
import type { Horizon } from './horizon.js';
import { fileNames, Files, LostFile, type Upload } from './files.js';
import { type Ids, isTemporary, randomId, temporaryId, uuid } from './ids.js';
import { Forgotten, Journal, type KeptCommand, type News, warn } from './journal.js';
import { areLinked, type KeyArgument, keyArguments, type Role, touched } from './links.js';
import { type CommandsAnswer, ended, type Json, type Known, type Outcome, type PortionError, type ReadsAnswer, type SeenRecord, type SentCommand, type Violation } from './protocol.js';
import { type Schema, type SchemaCommand, sentArguments, WrongCommand } from './schema.js';
import type { OpenStorage } from './storage.js';

const TOGETHER = 10; // ms: what is done meanwhile goes in one request
const DEFAULT_PACK = 100;
const DAY = 86_400_000;
const REMEMBERED = 30; // days
const ELSEWHERE = 1000; // ms: another window sends now
const OF_THE_FILE: readonly number[] = [400, 409, 413, 415, 422]; // what is wrong is the file, and not the user or the address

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
  readonly id: string;
  /** It is on the device: if the page is closed now, it will be done. Fails with {@link Rejected}. */
  readonly saved: Promise<void>;
  /** Fails with {@link Rejected}. */
  readonly done: Promise<Result>;
}

export interface WaitingCommand {
  readonly id: string;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  /** Sent, and nobody knows whether it was done: it can be cancelled no more. */
  readonly isSent: boolean;
  readonly attempts: number;
  /** Why it was not done the last time. */
  readonly error: { readonly code: string; readonly message: string } | null;
  /** How much of its files is there. A command without files has none. */
  readonly upload?: Upload;
}

export interface RejectedCommand {
  readonly id: string;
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

/** The commands that are not done yet, of all the windows. */
export interface Queue {
  readonly state: QueueState;
  /** @returns what ends it */
  subscribe(listener: (state: QueueState) => void): () => void;
  /** Goes on after the user has signed in. */
  resume(): void;
  /** Gives false when it is too late: the command may be done already. */
  cancel(id: string): Promise<boolean>;
  /** The user knows of a rejected command. */
  dismiss(id: string): void;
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
  /** "replaced": another one is taking its place. */
  status: 'waiting' | 'replaced' | 'done' | 'rejected' = 'waiting';
  /** null until it is on the device. */
  sent: SentCommand | null = null;
  sentAt: number | null = null;
  /** All the data that were on the screen hold it. */
  isHeld = false;
  attempts = 0;
  notBefore = 0;
  error: { readonly code: string; readonly message: string } | null = null;
  outcome: Outcome | null = null;
  reason: Rejected | null = null;
  /** The server has told that there is no file, though the command was sent. */
  lacksFiles = false;
  /** The names of its files. */
  readonly files: readonly string[];
  readonly saved: Deferred<undefined> = new Deferred();
  readonly done: Deferred<Json> = new Deferred();

  constructor(
    readonly id: string,
    readonly name: string,
    readonly args: Readonly<Record<string, unknown>>,
    readonly keys: readonly KeyArgument[],
    readonly described: SchemaCommand,
  ) {
    this.files = fileNames(described.files, args);
  }

  get seq(): number | null {
    return this.sent?.seq ?? null;
  }
}

class Deferred<Result> {
  finish!: (result: Result) => void;
  fail!: (reason: Rejected) => void;
  readonly promise: Promise<Result>;

  constructor() {
    this.promise = new Promise((finish, fail) => {
      this.finish = finish;
      this.fail = fail;
    });
    this.promise.catch(() => undefined); // who does not wait for the end learns of it from the queue
  }
}

export class LiveQueue implements Queue {
  /** What this client knows of has come from the storage. */
  readonly loaded: Promise<void>;
  readonly files: Files;
  private readonly journal: Journal;
  /** In the order they were given. */
  private commands: Command[] = [];
  /** The ids of those taken back: the storage may tell of them once more. */
  private readonly removed = new Set<string>();
  /** To be written down. */
  private ended: Outcome[] = [];
  private stopped: QueueState['stopped'] = null;
  private current: QueueState = Object.freeze({ waiting: [], rejected: [], stopped: null });
  private readonly listeners = new Set<(state: QueueState) => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** When the timer goes off. */
  private due = 0;
  private isSending = false;
  private isBringing = false;
  /** The files of the commands given before are on their way to the device. */
  private saves: Promise<unknown> | null = null;
  private fileFailures = 0;
  /** No file goes before. */
  private filesAt = 0;
  private failures = 0;
  private notBefore = 0;
  /** The last request has failed: before a command is marked as sent, it is asked whether there is a connection. */
  private isUnsure = false;
  /** ms: the server knows no longer what has become of a command. */
  private readonly remembered: number;

  constructor(
    private readonly schema: Schema,
    private readonly connection: Connection,
    private readonly ids: Ids,
    private readonly effects: Readonly<Record<string, Effect | undefined>>,
    private readonly screen: Screen,
    private readonly opened: Promise<OpenStorage>,
    files: string,
  ) {
    this.files = new Files(opened, connection, files, () => { this.changed(); });
    this.remembered = (schema.limits.retentionDays ?? REMEMBERED) * DAY;
    this.journal = new Journal(opened, this.remembered, (news) => { this.merge(news); }, () => { this.halt('forgotten', 'The storage was cleared in another window.'); });
    this.loaded = this.journal.settled();
    this.loaded.then(() => this.files.tidy(new Set(this.commands.flatMap(({ files: names }) => names)))).catch(warn);
  }

  get state(): QueueState {
    return this.current;
  }

  /** null when the server does no commands. Is known after `loaded`. */
  get known(): Known | null {
    return Object.keys(this.schema.commands ?? {}).length === 0 ? null : { client: this.journal.client, since: this.journal.last, waiting: this.waiting.flatMap(({ seq }) => seq ?? []) };
  }

  /** By this the storage knows whether it still belongs to the client. */
  get client(): string {
    return this.journal.client;
  }

  private get waiting(): Command[] {
    return this.commands.filter(({ status }) => status === 'waiting');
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
    const wrong = violations(described.args ?? { additionalProperties: false }, args, this.schema.$defs);
    const command = new Command(randomId(), name, given, keys, described);
    const run = { id: command.id, saved: command.saved.promise, done: command.done.promise };

    if (wrong.length > 0) {
      this.commands.push(command);
      this.refuse(command, { code: 'invalid_args', detail: wrong.map(({ pointer, detail }) => `${pointer}: ${detail}`).join('; '), errors: wrong });
      this.changed();

      return run;
    }

    const replaced = this.replaced(name, keys, described);
    const seen = described.anyVersion === true ? [] : this.seen(keys);
    this.commands.push(command);

    if (replaced !== null) {
      replaced.status = 'replaced';
    }

    this.changed();
    void this.save(command, args, seen, replaced);

    return run;
  }

  resume(): void {
    this.stopped = null;
    this.changed();
    this.wake();
  }

  /** There is a reason to think that the connection is back. */
  wake(): void {
    this.notBefore = 0;
    this.filesAt = 0;
    this.commands.forEach((command) => { command.notBefore = 0; });
    this.wait(0);
  }

  async cancel(id: string): Promise<boolean> {
    const command = this.waiting.find((one) => one.id === id);

    if (command === undefined) {
      return false;
    }

    await command.saved.promise.catch(() => undefined);
    const { seq } = command;

    if (seq === null || !(await this.journal.remove(seq).catch(() => false))) {
      return false;
    }

    this.withdraw(command, 'The command was cancelled.');
    this.changed();

    return true;
  }

  dismiss(id: string): void {
    const command = this.commands.find((one) => one.id === id && one.status === 'rejected');

    if (command !== undefined) {
      this.remove(command);
      this.changed();

      if (command.seq !== null) {
        this.journal.remove(command.seq).catch(warn);
      }
    }
  }

  /** @param isForgotten nothing of this user is left in the storage */
  async close(isForgotten: boolean): Promise<void> {
    this.halt('closed', 'The client is closed.');
    await (isForgotten ? this.journal.clear() : this.journal.settled());
  }

  /** What to show over data that hold what the horizon tells. */
  applying(horizon: Horizon): readonly Applying[] {
    return this.commands.flatMap(({ status, seq, name, args, described }) => {
      const effect = this.effects[name];

      return effect === undefined || ['rejected', 'replaced'].includes(status) || (seq !== null && horizon.has(seq)) ? [] : [{ name, args: this.real(args, described), effect }];
    });
  }

  /** Whether some command is held by one of them and not by the other. */
  differ(one: Horizon, another: Horizon): boolean {
    return this.commands.some(({ seq }) => seq !== null && one.has(seq) !== another.has(seq));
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

        this.finish(command, outcome);
        outcome.topics.forEach((topic) => topics.add(topic));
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

  /** Notices the commands all the data hold already. */
  settle(): void {
    for (const command of this.commands) {
      command.isHeld ||= command.status === 'done' && this.screen.holds(command.seq as number);
    }
  }

  /** What the storage has told: of the other windows, of the time before, and of what this one has just done. */
  private merge({ commands, gone }: News): void {
    const outcomes: Outcome[] = [];

    for (const kept of commands) {
      const { id, sent, sentAt, outcome } = kept;

      if (this.removed.has(id)) {
        continue;
      }

      let command = this.commands.find((one) => one.id === id);

      if (command === undefined) {
        command = this.restored(kept);
        this.commands.push(command);
      }

      command.sent = sent;
      command.sentAt = sentAt;

      if (outcome !== null && command.status === 'waiting') {
        command.outcome = outcome; // it is written down already
        outcomes.push(outcome);
      }
    }

    for (const command of this.commands.filter(({ seq }) => seq !== null && gone.includes(seq))) {
      if (command.status === 'waiting') {
        this.withdraw(command, 'The command was taken back in another window.');
      } else {
        this.remove(command);
      }
    }

    // those that have no number yet were given the last
    this.commands.sort((one, another) => (one.seq ?? Infinity) - (another.seq ?? Infinity) || 0);
    this.changed();
    this.learned(outcomes);

    if (this.waiting.length > 0) {
      this.timer ??= setTimeout(() => { void this.go(); }, ELSEWHERE); // the window that gave it may be closed already
    }
  }

  private restored({ id, sent, given, keys }: KeptCommand): Command {
    const command = new Command(id, sent.name, given, keys, this.schema.commands?.[sent.name] ?? {});
    command.sent = sent;
    command.saved.finish(undefined);

    return command;
  }

  private async save(command: Command, args: Readonly<Record<string, Json>>, seen: readonly Seen[], replaced: Command | null): Promise<void> {
    const { id, name, args: given, keys } = command;
    const make = (seq: number): KeptCommand => ({
      id,
      sent: {
        seq,
        name,
        args,
        // those given before have their numbers by now
        ...(seen.length === 0 ? {} : { seen: seen.map(({ own, ...record }) => ({ ...record, own: own.flatMap((one) => one.seq ?? []) })) }),
      },
      given: Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)),
      keys,
      sentAt: null,
      outcome: null,
      endedAt: null,
    });

    try {
      // a file takes long to be written, and the commands given after it must not go before
      if (command.files.length > 0 || this.saves !== null) {
        const saved = Promise.resolve(this.saves).then(() => this.files.saved(command.files));
        const ended = saved.catch(() => undefined);
        this.saves = ended;
        void ended.then(() => { this.saves = this.saves === ended ? null : this.saves; });
        await saved;
      }

      const { seq, isReplaced } = await this.journal.add(make, () => replaced?.seq ?? null);

      if (replaced !== null) {
        this.succeed(replaced, command, isReplaced);
      }

      command.saved.finish(undefined);

      if (command.outcome !== null) {
        await this.journal.end([{ ...command.outcome, seq }]); // it was refused before it had a number
      }

      if (this.removed.has(id)) {
        await this.journal.remove(seq);
      }

      this.wait(TOGETHER);
    } catch (error) {
      if (command.status === 'waiting') {
        this.refuse(command, { code: 'not_saved', detail: `The device could not keep the command: ${String(error)}` });
      }

      if (replaced !== null) {
        this.succeed(replaced, command, false);
      }

      this.changed();
    }
  }

  /** One command was to take the place of another. */
  private succeed(old: Command, command: Command, isReplaced: boolean): void {
    if (isReplaced) {
      this.remove(old);
      command.done.promise.then(old.done.finish, old.done.fail);
    } else {
      old.status = 'waiting'; // it went meanwhile
      this.changed();
    }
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

    return last?.name === name && last.sentAt === null && changes(touched(last.name, last.keys, this.ids)) === changes(own) ? last : null;
  }

  private seen(keys: readonly KeyArgument[]): Seen[] {
    return keys
      .filter(({ type, role }) => role === 'changes' && this.schema.types[type]?.version !== undefined)
      .map(({ type, key }) => {
        const id = entryId(type, this.ids.real(key));
        const seen = this.screen.seen(type, this.ids.real(key));
        const own = this.commands.filter((one) => (touched(one.name, one.keys, this.ids).get(id) ?? 'mentions') !== 'mentions' && one.status !== 'rejected' && !(seen === null ? one.isHeld : one.seq !== null && seen.horizon.has(one.seq)));

        return { t: type, k: key, version: seen?.version ?? null, own };
      });
  }

  private wait(ms: number): void {
    clearTimeout(this.timer);
    this.due = Date.now() + ms;
    this.timer = setTimeout(() => { void this.go(); }, ms);
  }

  private async go(): Promise<void> {
    this.timer = undefined;

    if (this.stopped !== null) {
      return;
    }

    const now = Date.now();
    void this.bring(now);

    if (this.isSending) {
      return;
    }

    const pack = now < this.notBefore ? [] : this.ready(now);

    if (pack.length === 0) {
      const files = this.isBringing || this.nextFile() === undefined ? Infinity : this.filesAt;
      const next = Math.min(files, Math.max(this.notBefore, Math.min(...this.waiting.filter((command) => command.seq !== null && this.hasFiles(command)).map(({ notBefore }) => notBefore))));

      if (next < Infinity) {
        this.wait(next - now);
      }

      return;
    }

    this.isSending = true;
    const isOurs = await (await this.opened).alone(() => this.deliver(pack), 'commands').catch(() => false);
    this.isSending = false;
    this.changed();
    this.wait(isOurs ? 0 : ELSEWHERE);
  }

  private async deliver(pack: readonly Command[]): Promise<void> {
    const isOld = ({ sentAt }: Command): boolean => sentAt !== null && sentAt < Date.now() - this.remembered + DAY;

    try {
      if (this.isUnsure || pack.some(isOld)) {
        // commands that never went stay free to be cancelled
        const { outcomes } = await this.connection.post<ReadsAnswer>('/read', { ...this.known, reads: {} }, 'reads');
        this.isUnsure = false;
        this.learned(ended(outcomes));
        // sent again, it might be done twice
        this.waiting.filter(isOld).forEach((command) => { this.refuse(command, { code: 'unknown', detail: 'It was sent too long ago: nobody knows whether it was done.' }); });
        this.changed();
      }

      await this.send(await this.taken(pack.filter(({ status }) => status === 'waiting')));
      this.failures = 0;
    } catch (failure) {
      this.failed(failure as RequestFailure);
    }
  }

  /** Those of them that are still to be sent, and are marked so. */
  private async taken(pack: readonly Command[]): Promise<readonly Command[]> {
    const given = pack.map(({ seq }) => seq as number);
    const seqs = await this.journal.take(given).catch((error: unknown) => {
      if (error instanceof Forgotten) {
        this.halt('forgotten', error.message);

        return [];
      }

      warn(error);

      return given;
    });

    return pack.filter(({ seq, status }) => status === 'waiting' && seqs.includes(seq as number));
  }

  /** Those whose time has come, in the order of the numbers; who depends on a waiting one waits too. */
  private ready(now: number): Command[] {
    const held: ReadonlyMap<string, Role>[] = [];
    const ready: Command[] = [];

    for (const command of this.waiting.filter(({ seq }) => seq !== null)) {
      const own = touched(command.name, command.keys, this.ids);

      if (command.notBefore > now || !this.hasFiles(command) || held.some((one) => areLinked(one, own))) {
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

    let answer: CommandsAnswer;

    try {
      answer = await this.connection.post<CommandsAnswer>('/commands', { client: this.journal.client, commands: pack.map(({ sent }) => sent) }, 'outcomes');
    } catch (failure) {
      const { status, code, message } = failure as RequestFailure;

      if ((status !== 400 || code !== 'malformed') && status !== 413) {
        throw failure;
      }

      if (pack.length === 1) {
        pack.forEach((command) => { this.refuse(command, { code, detail: message }); });
        this.changed();
      } else {
        const half = Math.ceil(pack.length / 2);
        await this.send(pack.slice(0, half));
        await this.send(pack.slice(half));
      }

      return;
    }

    const failed = new Map(answer.failed.map(({ seq, error }) => [seq, error]));
    this.learned(ended(answer.outcomes));

    for (const command of pack.filter(({ status }) => status === 'waiting')) {
      const error = failed.get(command.seq as number) ?? { code: 'at_work', detail: 'The server has not finished it yet.' };

      if (error.code === 'unresolved_id' && !this.waiting.some((one) => isCreator(one, command))) {
        this.refuse(command, { code: 'dependency_failed', detail: error.detail });
      } else {
        if (error.code === 'file_missing') {
          command.lacksFiles = true;
          command.files.forEach((name) => { this.files.missed(name); });
        }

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

  private finish(command: Command, outcome: Outcome & { readonly status: 'done' }): void {
    command.status = 'done';
    this.write(command, outcome);
    this.release(command);
    command.done.finish(outcome.result);
  }

  private refuse(command: Command, error: PortionError): void {
    const reason = new Rejected(error.code, error.detail, error.errors);
    command.status = 'rejected';
    command.reason = reason;
    this.write(command, { seq: command.seq ?? 0, status: 'rejected', error });
    command.saved.fail(reason);
    command.done.fail(reason);
    this.orphan(command);
  }

  private write(command: Command, outcome: Outcome): void {
    if (command.outcome === null) {
      command.outcome = outcome;

      if (command.seq !== null) {
        this.ended.push(outcome);
      }
    }
  }

  /** The command will not be done, and the user knows why. */
  private withdraw(command: Command, message: string): void {
    this.remove(command);
    command.status = 'rejected';
    command.done.fail(new Rejected('cancelled', message));
    this.orphan(command);
  }

  private remove(command: Command): void {
    this.commands = this.commands.filter((one) => one !== command);
    this.removed.add(command.id);
    this.release(command);
  }

  /** The files of the command are needed no more, unless by another one. */
  private release(command: Command): void {
    const others = new Set(this.commands.flatMap((one) => (one === command || one.status === 'done' ? [] : one.files)));
    this.files.remove(command.files.filter((name) => !others.has(name))).catch(warn);
  }

  /** What was sent once had its files on the server. */
  private hasFiles({ sentAt, lacksFiles, files }: Command): boolean {
    return (sentAt !== null && !lacksFiles) || files.every((name) => this.files.isWhole(name));
  }

  /** Brings the files the waiting commands speak of, one after another, while the other commands go. */
  private async bring(now: number): Promise<void> {
    if (this.isBringing || now < this.filesAt || this.nextFile() === undefined) {
      return;
    }

    this.isBringing = true;
    const isOurs = await (await this.opened).alone(async () => {
      for (let name = this.nextFile(); name !== undefined && this.stopped === null && Date.now() >= this.filesAt; name = this.nextFile()) {
        await this.bringOne(name);
      }
    }, 'files').catch(() => false);
    this.isBringing = false;
    const ms = isOurs ? 0 : ELSEWHERE;

    if (this.timer === undefined || Date.now() + ms < this.due) {
      this.wait(ms);
    }
  }

  private nextFile(): string | undefined {
    return this.waiting.filter((command) => command.seq !== null && !this.hasFiles(command)).flatMap(({ files }) => files).find((name) => !this.files.isWhole(name));
  }

  private async bringOne(name: string): Promise<void> {
    const needing = (): Command[] => this.waiting.filter(({ files }) => files.includes(name));

    try {
      await this.files.bring(name, () => this.stopped === null && needing().length > 0);
      this.fileFailures = 0;
    } catch (failure) {
      if (failure instanceof LostFile) {
        needing().forEach((command) => { this.refuse(command, { code: 'file_missing', detail: failure.message }); });
      } else if (failure instanceof RequestFailure && failure.isPassing) {
        this.filesAt = Date.now() + Math.max(pause(this.fileFailures++), failure.after ?? 0);
        needing().forEach((command) => { command.error = { code: failure.code, message: failure.message }; });
      } else {
        const { status, message } = failure as RequestFailure;

        if (OF_THE_FILE.includes(status)) {
          needing().forEach((command) => { this.refuse(command, { code: status === 413 ? 'file_too_large' : 'file_refused', detail: message }); });
        } else {
          this.failed(failure as RequestFailure);
        }
      }

      this.changed();
    }
  }

  /** Nobody will create what the others need. */
  private orphan(creator: Command): void {
    for (const command of this.waiting) {
      if (isCreator(creator, command) && command.status === 'waiting') {
        this.refuse(command, { code: 'dependency_failed', detail: `The command "${creator.name}" that was to create the record is not done.` });
      }
    }
  }

  /** Nothing is sent any more. */
  private halt(code: string, message: string): void {
    clearTimeout(this.timer);
    this.stopped = { code, message };
    this.changed();
  }

  private changed(): void {
    if (this.ended.length > 0) {
      this.journal.end(this.ended.splice(0)).catch(warn);
    }

    this.current = Object.freeze({
      waiting: Object.freeze(this.waiting.map(({ id, name, args, sentAt, attempts, error, files }) => Object.freeze({ id, name, args, isSent: sentAt !== null, attempts, error, ...(files.length === 0 ? {} : { upload: this.files.progress(files) }) }))),
      rejected: Object.freeze(this.commands.flatMap(({ id, name, args, reason }) => (reason === null ? [] : [Object.freeze({ id, name, args, reason })]))),
      stopped: this.stopped,
    });
    this.screen.show();
    [...this.listeners].forEach((listener) => { listener(this.current); });
  }
}

/** What the user looked at: the own commands get their numbers later. */
interface Seen extends Omit<SeenRecord, 'own'> {
  readonly own: readonly Command[];
}

/** Whether the second needs a record the first creates. */
function isCreator(first: Command, second: Command): boolean {
  const created = first.keys.filter(({ role }) => role === 'creates').map(({ key }) => key);

  return first !== second && second.keys.some(({ key, role }) => role !== 'creates' && created.includes(key));
}
