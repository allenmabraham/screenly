"use client";

import { useRef } from "react";

export function useTrackPlayback(slug: string) {
  const recorded = useRef<string | null>(null);
  return () => {
    if (recorded.current === slug) return;
    recorded.current = slug;
    const storageKey = `screenly:viewed:${slug}`;

    try {
      if (window.sessionStorage.getItem(storageKey)) {
        return;
      }
      window.sessionStorage.setItem(storageKey, "true");
    } catch {
      // Privacy settings may disable session storage; tracking remains optional.
    }

    void fetch(`/api/videos/${encodeURIComponent(slug)}/views`, {
      method: "POST",
      keepalive: true,
    }).catch(() => {
      // Analytics must not interrupt playback when the connection drops.
    });
  };
}
