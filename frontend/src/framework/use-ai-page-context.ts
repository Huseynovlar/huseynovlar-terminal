import { useEffect, useRef } from "react";

export interface RegisteredAiPageContext {
  route: string;
  symbol?: string;
  entityLabel?: string;
  updatedAt: number;
  payload: Record<string, unknown>;
}

let activeContext: RegisteredAiPageContext | null = null;
const listeners = new Set<() => void>();

export function getActiveAiPageContext(): RegisteredAiPageContext | null {
  return activeContext;
}

export function subscribeAiPageContext(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function setActiveAiPageContext(next: RegisteredAiPageContext | null): void {
  activeContext = next;
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // ignore
    }
  }
}

/**
 * Registers structured live page data for the docked AI Inspector (`/ws/ai`).
 * Ensures clicking "AI Сводка" anywhere (including Header) sends the full
 * snapshot of the active page (charts, tables, positions, zones, macro, etc.)
 * rather than only header/balance info.
 */
export function useAiPageContext(
  route: string,
  payload: Record<string, unknown> | null | undefined,
  meta?: { symbol?: string; entityLabel?: string },
): void {
  const routeRef = useRef(route);
  routeRef.current = route;

  const serialized = payload ? JSON.stringify(payload) : "";
  const symbol = meta?.symbol;
  const entityLabel = meta?.entityLabel;

  useEffect(() => {
    if (!payload) return;
    setActiveAiPageContext({
      route,
      symbol,
      entityLabel,
      updatedAt: Date.now(),
      payload,
    });
  }, [route, symbol, entityLabel, serialized]);

  useEffect(() => {
    return () => {
      if (activeContext?.route === routeRef.current) {
        setActiveAiPageContext(null);
      }
    };
  }, []);
}
