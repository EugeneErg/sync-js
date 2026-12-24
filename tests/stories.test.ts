import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createClient, type Rejected } from '../src/index.js';
import type { CommandsAnswer, Outcome, SentCommand } from '../src/protocol.js';
import { schema, type Shop } from './shop.js';

interface Story {
  readonly about: string;
  readonly steps: readonly { readonly commands?: { readonly commands: readonly (Omit<SentCommand, 'args'> & Partial<SentCommand>)[] }; readonly response: CommandsAnswer }[];
}

const directory = new URL('./protocol/', import.meta.url);
const stories = readdirSync(directory)
  .filter((name) => /^\d/.test(name))
  .map((name) => [name.replace('.json', ''), JSON.parse(readFileSync(new URL(name, directory), 'utf8')) as Story] as const)
  .filter(([, { steps }]) => steps[0]?.commands !== undefined);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it.each(stories)('the commands of the story %s', async (_, { steps: [first] }) => {
  const { commands: { commands } = { commands: [] }, response } = first as Story['steps'][number];
  const sent: SentCommand[][] = [];
  const sync = createClient<Shop>({
    schema: { ...schema, commands: { ...schema.commands, fly: {} } }, // the front may be newer than the server
    fetch: (_url, init) => {
      sent.push((JSON.parse(init?.body as string) as { commands: SentCommand[] }).commands);

      return sent.length === 1 ? Promise.resolve(Response.json(response)) : new Promise(() => undefined);
    },
  });
  const ends = new Map<number, unknown>();

  const numbers = new Map<string, number>();

  for (const { seq, name, args = {} } of commands) {
    const { id, done } = sync.run(name as 'renameBook', args as { id: string; title: string });
    numbers.set(id, seq);
    done.then((result) => { ends.set(seq, result); }, (error: unknown) => { ends.set(seq, (error as Rejected).code); });
  }

  await vi.advanceTimersByTimeAsync(20);
  const asked = commands.map(({ seq, name, args = {} }) => ({ seq, name, args }));
  const refused = sync.queue.state.rejected.filter(({ reason }) => reason.code === 'invalid_args').map(({ id }) => numbers.get(id));

  expect(sent.flat().map(({ seq, name, args }) => ({ seq, name, args }))).toEqual(asked.filter(({ seq }) => !refused.includes(seq)));
  expect(Object.fromEntries(ends)).toEqual(Object.fromEntries(response.outcomes.map((outcome: Outcome) => [outcome.seq, outcome.status === 'done' ? outcome.result : outcome.error.code])));

  for (const { id, reason } of sync.queue.state.rejected) {
    const outcome = response.outcomes.find((one) => one.seq === numbers.get(id));

    if (outcome?.status === 'rejected' && outcome.error.errors !== undefined) {
      expect(reason.violations.map(({ pointer }) => pointer).toSorted()).toEqual(outcome.error.errors.map(({ pointer }) => pointer).toSorted());
    }
  }

  await sync.close({ pending: 'discard' });
});
