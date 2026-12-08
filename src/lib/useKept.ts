import { useCallback } from "react";
import { useAppStore } from "./store";

/** `useState` whose value lives in the store, so a Models tab opens on what it
 * showed last (or what `preloadModelTabs` fetched at start) and refreshes
 * behind it, as the Chat tab's lists do. */
export function useKept<T>(key: string, initial: T): [T, (value: T) => void] {
  const value = useAppStore((s) => s.kept[key]) as T | undefined;
  const set = useCallback((next: T) => useAppStore.getState().keep(key, next), [key]);
  return [value === undefined ? initial : value, set];
}
