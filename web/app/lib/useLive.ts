'use client';
import { useEffect, useState } from 'react';
import { LiveFeed, callEvents } from './live';
import type { BrainStore } from './store';

/**
 * Subscribe once the graph loads. Public activity has no node IDs or search text.
 */
export function useLive(store: BrainStore, enabled: boolean) {
  const [available, setAvailable] = useState(false);
  const [feed] = useState(() => new LiveFeed(() => {
    store.liveOwns = true;
    setAvailable(true);
  }));

  useEffect(() => {
    if (!enabled) return;
    const off = feed.on((c, fresh) => {
      if (fresh) store.flash.push(...callEvents(c));
    });
    feed.start();
    return () => {
      off();
      feed.stop();
    };
  }, [feed, store, enabled]);

  return { feed, available };
}
