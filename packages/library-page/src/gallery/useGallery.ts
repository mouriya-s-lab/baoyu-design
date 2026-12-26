/**
 * What the gallery reads, each source on its own: the marketplaces (`marketplaces`), then each one's entries
 * (`marketplaces.entries`, all asked at once, each answered alone), the connected sites' types (`types.sites`, each
 * site with its own answer or error) and this computer's types (`types`). A source that cannot be read, or is slow,
 * says so in its own tab; the others never wait for it. Entries are the ones read last, except that the official
 * marketplace's, when old (`marketStale`), are then fetched again while they stay on screen.
 */
import type { GalleryEntry, MarketplaceView, TypesResponse } from '@openartifactsai/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText, useRead, useSettings, type Read } from '../settings/shared.tsx';
import { useSites } from '../settings/SiteTypes.tsx';
import { entriesAnswerOf, marketplacesOf, marketStale, mayAddMarkets, mayMakeTemplates } from './logic.ts';

/** A source still reading after this long says it is slow (its own read still runs to the daemon's limit). */
export const SLOW_MS = 8000;

/** Whether `loading` has gone on for longer than {@link SLOW_MS}. */
export function useSlow(loading: boolean): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!loading) return;
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(timer);
  }, [loading]);
  return slow;
}

/** One marketplace's entries as last read, or being read. */
export interface MarketState {
  view: MarketplaceView;
  status: 'loading' | 'ready' | 'error';
  /** The entries (a failed read keeps the ones read before, as the daemon does). */
  entries: GalleryEntry[];
  error: string;
  notes: string[];
}

export interface GalleryData {
  /** The marketplaces, in the daemon's order; null before the first answer. */
  markets: MarketplaceView[] | null;
  /** Whether marketplaces can be added here, and a package installed from a file: not where the app that carries Open Artifacts says no. */
  mayAdd: boolean;
  /** Whether the person's own templates have a place here. */
  mayMake: boolean;
  /** Why the list could not be read ('' when it was). */
  listError: string;
  /** Each marketplace's entries, by name. */
  entries: Record<string, MarketState>;
  sites: ReturnType<typeof useSites>;
  types: Read<TypesResponse>;
  /** Reads the list again, then every marketplace's entries (as last fetched). */
  load(): void;
  /** Reads one marketplace's entries again; `refresh`: fetched from the marketplace now. */
  loadMarket(view: MarketplaceView, refresh?: boolean): void;
  /** The person's Refresh: every marketplace fetched now, the sites' and this computer's types read again. */
  refreshAll(): void;
  /** After an install or an update: how the entries stand here is read again (the ones read well; no fetch). */
  standingChanged(): void;
}

export function useGalleryData(): GalleryData {
  const { api } = useSettings();
  const [list, setList] = useState<{ markets: MarketplaceView[] | null; mayAdd: boolean; mayMake: boolean; error: string }>({ markets: null, mayAdd: false, mayMake: false, error: '' });
  const [entries, setEntries] = useState<Record<string, MarketState>>({});
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  // Each read of a marketplace, numbered: an answer that a newer read overtook is dropped.
  const runs = useRef(new Map<string, number>());
  const listRun = useRef(0);

  const loadMarket = useCallback(
    (view: MarketplaceView, refresh = false, thenIfStale = false) => {
      const run = (runs.current.get(view.name) ?? 0) + 1;
      runs.current.set(view.name, run);
      setEntries((all) => ({ ...all, [view.name]: { view: all[view.name]?.view ?? view, status: 'loading', entries: all[view.name]?.entries ?? [], error: '', notes: all[view.name]?.notes ?? [] } }));
      api.call<unknown>('marketplaces.entries', { query: { name: view.name, ...(refresh ? { refresh: '1' } : {}) } }).then(
        (value) => {
          if (runs.current.get(view.name) !== run) return;
          const answer = entriesAnswerOf(value);
          const now = answer.marketplace ?? view;
          setEntries((all) => ({ ...all, [view.name]: { view: now, status: now.error ? 'error' : 'ready', entries: answer.entries, error: now.error ?? '', notes: answer.notes } }));
          if (thenIfStale && marketStale(now)) loadMarket(now, true);
        },
        (failure: unknown) => {
          if (runs.current.get(view.name) !== run) return;
          setEntries((all) => ({ ...all, [view.name]: { view, status: 'error', entries: all[view.name]?.entries ?? [], error: errorText(failure), notes: [] } }));
        },
      );
    },
    [api],
  );

  /** The list, then each marketplace: fetched now (`refresh`), else as last read and fetched again only when old. */
  const readAll = useCallback((refresh: boolean) => {
    const run = ++listRun.current;
    api.call<unknown>('marketplaces').then(
      (value) => {
        if (run !== listRun.current) return;
        const markets = marketplacesOf(value);
        setList({ markets, mayAdd: mayAddMarkets(value), mayMake: mayMakeTemplates(value), error: '' });
        // A marketplace removed meanwhile is gone from the entries too.
        setEntries((all) => Object.fromEntries(Object.entries(all).filter(([name]) => markets.some((m) => m.name === name))));
        for (const view of markets) loadMarket(view, refresh, !refresh);
      },
      (failure: unknown) => run === listRun.current && setList((s) => ({ ...s, error: errorText(failure) })),
    );
  }, [api, loadMarket]);

  const load = useCallback(() => readAll(false), [readAll]);
  useEffect(() => load(), [load]);

  const sites = useSites();
  const types = useRead<TypesResponse>('types');

  const standingChanged = useCallback(() => {
    // Only the ones read well: one never read (or failing) would be fetched again from its host.
    for (const state of Object.values(entriesRef.current)) if (state.status === 'ready') loadMarket(state.view);
    if (sites.sites?.sites.length) sites.load();
    types.again();
  }, [loadMarket, sites, types]);

  const refreshAll = useCallback(() => {
    readAll(true);
    sites.load();
    types.again();
  }, [readAll, sites, types]);

  return { markets: list.markets, mayAdd: list.mayAdd, mayMake: list.mayMake, listError: list.error, entries, sites, types, load, loadMarket, refreshAll, standingChanged };
}
