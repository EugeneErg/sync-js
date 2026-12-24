import { afterEach, describe, expect, it, vi } from 'vitest';
import { browser } from '../src/surroundings.js';

class Page extends EventTarget {
  visibilityState = 'visible';
  readonly defaultView = new EventTarget();
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('a page of a browser', () => {
  it('tells when somebody may look again and when there is a connection', () => {
    const page = new Page();
    vi.stubGlobal('document', page);
    const surroundings = browser();
    const told = { visible: vi.fn(), online: vi.fn() };
    const stop = surroundings.watch(told);
    expect(surroundings.isVisible()).toBe(true);

    page.visibilityState = 'hidden';
    page.dispatchEvent(new Event('visibilitychange'));
    expect([surroundings.isVisible(), told.visible.mock.calls.length]).toEqual([false, 0]);

    page.visibilityState = 'visible';
    page.dispatchEvent(new Event('visibilitychange'));
    page.defaultView.dispatchEvent(new Event('online'));
    stop();
    page.dispatchEvent(new Event('visibilitychange'));
    page.defaultView.dispatchEvent(new Event('online'));

    expect([told.visible.mock.calls.length, told.online.mock.calls.length]).toEqual([1, 1]);
  });

  it('is not needed', () => {
    const surroundings = browser();
    const stop = surroundings.watch({ visible: () => undefined, online: () => undefined });
    stop();

    expect(surroundings.isVisible()).toBe(true);
  });
});
