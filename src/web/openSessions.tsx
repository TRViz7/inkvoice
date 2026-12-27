import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";

type OpenSessionRegistry = {
  openSessionIds: Set<string>;
  registerOpenSession: (sessionId: string) => () => void;
};

const OpenSessionContext = createContext<OpenSessionRegistry | null>(null);

export function OpenSessionProvider({ children }: { children: ReactNode }) {
  const [counts, setCounts] = useState<Map<string, number>>(() => new Map());

  const registerOpenSession = useCallback((sessionId: string) => {
    setCounts((current) => {
      const next = new Map(current);
      next.set(sessionId, (next.get(sessionId) ?? 0) + 1);
      return next;
    });
    return () => {
      setCounts((current) => {
        const next = new Map(current);
        const count = next.get(sessionId) ?? 0;
        if (count <= 1) next.delete(sessionId);
        else next.set(sessionId, count - 1);
        return next;
      });
    };
  }, []);

  const value = useMemo<OpenSessionRegistry>(
    () => ({
      openSessionIds: new Set(counts.keys()),
      registerOpenSession
    }),
    [counts, registerOpenSession]
  );

  return <OpenSessionContext.Provider value={value}>{children}</OpenSessionContext.Provider>;
}

export function useRegisterOpenSession(sessionId: string | null | undefined) {
  const registry = useContext(OpenSessionContext);
  const registerOpenSession = registry?.registerOpenSession;

  useEffect(() => {
    if (!registerOpenSession || !sessionId) return;
    return registerOpenSession(sessionId);
  }, [registerOpenSession, sessionId]);
}

export function useOpenSessionIds() {
  return useContext(OpenSessionContext)?.openSessionIds ?? new Set<string>();
}
