import { expect, it, vi } from 'vitest';
import type { Listener } from '../src/index.js';
import { centrifugo, type CentrifugeClient, type CentrifugeSubscription } from '../src/centrifugo.js';

type Told = (context?: object) => void;

/** Remembers who listens, and lets the test tell them. */
class Emitter {
  private readonly listeners = new Map<string, Told>();

  on(event: string, listener: (context: never) => void): void {
    this.listeners.set(event, listener as Told);
  }

  tell(event: string, context: object = {}): void {
    this.listeners.get(event)?.(context);
  }
}

class Subscription extends Emitter implements CentrifugeSubscription {
  isOn = false;

  subscribe(): void {
    this.isOn = true;
  }

  unsubscribe(): void {
    this.isOn = false;
    this.tell('unsubscribed', { code: 0, reason: 'unsubscribe called' });
  }
}

class Centrifuge extends Emitter implements CentrifugeClient<Subscription> {
  readonly subscriptions = new Map<string, Subscription>();
  isOn = false;

  connect(): void {
    this.isOn = true;
  }

  disconnect(): void {
    this.isOn = false;
    this.subscriptions.forEach((one) => { one.unsubscribe(); });
    this.tell('disconnected');
  }

  newSubscription(channel: string): Subscription {
    const made = new Subscription();
    this.subscriptions.set(channel, made);

    return made;
  }

  removeSubscription(subscription: Subscription | null): void {
    this.subscriptions.forEach((one, channel) => {
      if (one === subscription) {
        this.subscriptions.delete(channel);
      }
    });
  }
}

const opened = (options?: { prefix: string }): { client: Centrifuge; told: string[]; connection: ReturnType<ReturnType<typeof centrifugo>['open']> } => {
  const client = new Centrifuge();
  const told: string[] = [];
  const listener: Listener = {
    changed: (topics) => { told.push(...topics); },
    connected: () => { told.push('+'); },
    disconnected: () => { told.push('-'); },
  };

  return { client, told, connection: centrifugo(() => client, options).open(listener) };
};

it('subscribes to what is to be heard, and to nothing else', () => {
  const { client, connection } = opened();
  connection.listen(new Set(['a', 'b']));
  const b = client.subscriptions.get('sync:b');
  connection.listen(new Set(['b', 'c']));

  expect(client.isOn).toBe(true);
  expect([...client.subscriptions.keys()]).toEqual(['sync:b', 'sync:c']);
  expect(client.subscriptions.get('sync:b')).toBe(b);
  expect(b?.isOn).toBe(true);

  const other = opened({ prefix: 'shop.' });
  other.connection.listen(new Set(['a']));

  expect([...other.client.subscriptions.keys()]).toEqual(['shop.a']);
});

it('tells what has changed, and what may have', () => {
  const { client, told, connection } = opened();
  connection.listen(new Set(['a']));
  const a = client.subscriptions.get('sync:a');
  client.tell('connected');
  a?.tell('subscribed', { recovered: false });
  a?.tell('publication');
  client.tell('connecting');
  client.tell('connected');
  a?.tell('subscribed', { recovered: true }); // nothing was lost
  client.tell('disconnected');

  expect(told).toEqual(['+', 'a', 'a', '-', '+', '-']);
});

it('says why a topic is not heard', () => {
  const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined);
  const { client, told, connection } = opened();
  connection.listen(new Set(['a']));
  client.subscriptions.get('sync:a')?.tell('unsubscribed', { code: 106, reason: 'limit exceeded' });

  expect(warn).toHaveBeenCalledExactlyOnceWith('sync: Centrifugo does not let listen to "sync:a": limit exceeded (106). It is read by time.');

  connection.listen(new Set(['b']));
  connection.close();

  expect(warn).toHaveBeenCalledTimes(1);
  expect(told).toEqual([]);
  expect(client.isOn).toBe(false);
});
