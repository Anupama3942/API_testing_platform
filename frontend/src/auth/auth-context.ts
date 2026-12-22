import { createContext, useContext } from "react";
import type { Credentials, MonitorSummary, PublicUser } from "../api/contracts";

export type AuthState =
  | { status: "signed-out"; notice?: "expired" }
  | { status: "signing-in" }
  | { status: "signed-in"; profile: PublicUser; expiresAt: number };

interface AuthContextValue {
  state: AuthState;
  signIn: (credentials: Credentials, signal: AbortSignal) => Promise<void>;
  signOut: () => void;
  loadMonitors: (signal: AbortSignal) => Promise<MonitorSummary>;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const auth = useContext(AuthContext);
  if (auth === null) throw new Error("Authentication provider is missing.");
  return auth;
}
