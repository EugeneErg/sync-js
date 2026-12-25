import type { Channel } from './channel.js';

/** What is needed of the package `centrifuge`, so that it stays a choice of the project. */
export interface CentrifugeClient<Subscription extends CentrifugeSubscription = CentrifugeSubscription> {
  on(event: 'connected' | 'connecting' | 'disconnected', listener: () => void): unknown;
  connect(): void;
  disconnect(): void;
  newSubscription(channel: string): Subscription;
  removeSubscription(subscription: NoInfer<Subscription> | null): void;
}

export interface CentrifugeSubscription {
  on(event: 'subscribed', listener: (context: { readonly recovered?: boolean }) => void): unknown;
  on(event: 'publication', listener: () => void): unknown;
  on(event: 'unsubscribed', listener: (context: { readonly code: number; readonly reason: string }) => void): unknown;
  subscribe(): void;
  unsubscribe(): void;
}

export interface CentrifugoOptions {
  /** What the names of the channels begin with, the same as on the server. */
  readonly prefix?: string;
}

/**
 * The signals through Centrifugo:
 *
 *     channel: centrifugo(() => new Centrifuge('wss://shop.example/connection/websocket'))
 *
 * @param made a client for this only: it is connected while somebody looks at the data, and closed after that
 */
export function centrifugo<Subscription extends CentrifugeSubscription>(made: () => CentrifugeClient<Subscription>, { prefix = 'sync:' }: CentrifugoOptions = {}): Channel {
  return {
    open(listener) {
      const client = made();
      const subscriptions = new Map<string, Subscription>();
      let isClosed = false;
      client.on('connected', () => { listener.connected(); });
      client.on('connecting', () => { listener.disconnected(); });
      client.on('disconnected', () => {
        if (!isClosed) {
          listener.disconnected();
        }
      });
      client.connect();

      return {
        listen(topics) {
          for (const [topic, subscription] of subscriptions) {
            if (!topics.has(topic)) {
              subscriptions.delete(topic);
              subscription.unsubscribe();
              client.removeSubscription(subscription);
            }
          }

          for (const topic of topics) {
            if (subscriptions.has(topic)) {
              continue;
            }

            const subscription = client.newSubscription(prefix + topic);
            subscriptions.set(topic, subscription);
            subscription.on('publication', () => { listener.changed([topic]); });
            subscription.on('subscribed', ({ recovered }) => {
              if (recovered !== true) { // else everything missed has come as publications
                listener.changed([topic]);
              }
            });
            subscription.on('unsubscribed', ({ code, reason }) => {
              if (subscriptions.has(topic)) {
                console.warn(`sync: Centrifugo does not let listen to "${prefix}${topic}": ${reason} (${String(code)}). It is read by time.`);
              }
            });
            subscription.subscribe();
          }
        },
        close() {
          isClosed = true;
          subscriptions.clear();
          client.disconnect();
        },
      };
    },
  };
}
