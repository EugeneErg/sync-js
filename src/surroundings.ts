/** Where the client works: a page of a browser, a telephone, a test. */
export interface Surroundings {
  /** Whether somebody may be looking: a hidden page is not refreshed. */
  isVisible(): boolean;
  /** @returns what ends it */
  watch(told: { readonly visible: () => void; readonly online: () => void }): () => void;
}

/** A page of a browser; elsewhere, somebody who always looks and is always connected. */
export function browser(): Surroundings {
  const page = typeof document === 'undefined' ? null : document;

  return {
    isVisible: () => page === null || page.visibilityState === 'visible',
    watch: ({ visible, online }) => {
      const changed = (): void => {
        if (page?.visibilityState === 'visible') {
          visible();
        }
      };
      page?.addEventListener('visibilitychange', changed);
      page?.defaultView?.addEventListener('online', online);

      return () => {
        page?.removeEventListener('visibilitychange', changed);
        page?.defaultView?.removeEventListener('online', online);
      };
    },
  };
}
