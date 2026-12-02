import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaults, makeQuote } from './domain';
import {
  HISTORY_KEY, captureSnapshot, pruneOrphanHistoryAfterLoad, saveHistory,
  type HistoryStorage, type QuoteSnapshot,
} from './history';
import { load } from './storage';

// STE-943 F2: startup history cleanup must never run against the empty quote
// list produced by a failed primary-store load. These tests drive the exact
// startup sequence (load() then prune) with map-backed storage.

type Store = HistoryStorage & { data: Map<string, string> };

function memoryStorage(seed: Record<string, string> = {}): Store {
  const data = new Map(Object.entries(seed));
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); } };
}

function startup(store: Store) {
  vi.stubGlobal('localStorage', store);
  const loaded = load();
  const pruned = pruneOrphanHistoryAfterLoad(loaded.error, loaded.data.quotes.map(q => q.id), store);
  return { loaded, pruned };
}

afterEach(() => vi.unstubAllGlobals());

describe('startup history pruning', () => {
  it('keeps stored history byte-for-byte when the draft store cannot be loaded', () => {
    const quote = makeQuote('roofing', defaults);
    const store = memoryStorage();
    saveHistory([captureSnapshot(quote, 'kept')], store);
    const before = store.data.get(HISTORY_KEY)!;
    store.data.set('revive-quotes-v1', '{not valid json');

    const { loaded, pruned } = startup(store);

    expect(loaded.error).toBeTruthy();
    expect(pruned).toEqual({ removed: 0, error: '' });
    expect(store.data.get(HISTORY_KEY)).toBe(before);
  });

  it('keeps stored history when the draft store is unavailable', () => {
    const quote = makeQuote('roofing', defaults);
    const store = memoryStorage();
    saveHistory([captureSnapshot(quote, 'kept')], store);
    const before = store.data.get(HISTORY_KEY)!;
    const throwing = {
      data: store.data,
      getItem: (k: string) => { if (k === 'revive-quotes-v1') throw new Error('storage unavailable'); return store.data.get(k) ?? null; },
      setItem: (k: string, v: string) => { store.data.set(k, v); },
    };

    const { loaded, pruned } = startup(throwing);

    expect(loaded.error).toBeTruthy();
    expect(pruned).toEqual({ removed: 0, error: '' });
    expect(store.data.get(HISTORY_KEY)).toBe(before);
  });

  it('still prunes genuine orphans after a successful load', () => {
    const live = makeQuote('roofing', defaults);
    const gone = makeQuote('renovation', defaults);
    const store = memoryStorage();
    saveHistory([captureSnapshot(live), captureSnapshot(gone)], store);
    store.data.set('revive-quotes-v1', JSON.stringify({ version: 1, quotes: [live], pricing: defaults }));

    const { loaded, pruned } = startup(store);

    expect(loaded.error).toBe('');
    expect(pruned).toEqual({ removed: 1, error: '' });
    const after = JSON.parse(store.data.get(HISTORY_KEY)!).snapshots as QuoteSnapshot[];
    expect(after.map(s => s.quoteId)).toEqual([live.id]);
  });
});
