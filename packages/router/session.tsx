import { createContext, useContext } from "react";

export type SessionStatus = "loading" | "authenticated" | "unauthenticated";

export type SessionState = {
  status: SessionStatus;
  data: { user: { id: number } } | null;
};

// The web app provides the signed in user (see apps/web/pages/_app.tsx); the
// mobile app passes its own auth to the hooks instead
export const SessionContext = createContext<SessionState>({
  status: "loading",
  data: null,
});

export const useSession = () => useContext(SessionContext);
