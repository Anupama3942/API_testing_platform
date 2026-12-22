import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { api, ApiError } from "../api/client";
import type { Credentials } from "../api/contracts";
import { AuthContext } from "./auth-context";
import type { AuthState } from "./auth-context";

interface Attempt {
  controller: AbortController;
  token?: string;
  expiresAt?: number;
}

// The expiry is a UI hint. Only the API verifies a token and authorizes access.
function readExpiry(token: string): number | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || !parts[1]) return null;
    const payload: unknown = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
    if (!payload || typeof payload !== "object" || !("exp" in payload)) return null;
    return typeof payload.exp === "number" && Number.isSafeInteger(payload.exp * 1000)
      ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

export default function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: "signed-out" });
  const active = useRef<Attempt | null>(null);

  const clearSession = useCallback((notice?: "expired") => {
    const previous = active.current;
    active.current = null;
    previous?.controller.abort();
    setState({ status: "signed-out", notice });
  }, []);

  const signOut = useCallback(() => clearSession(), [clearSession]);

  useEffect(() => () => {
    active.current?.controller.abort();
    active.current = null;
  }, []);

  const signIn = useCallback(async (credentials: Credentials, signal: AbortSignal) => {
    active.current?.controller.abort();
    const attempt: Attempt = { controller: new AbortController() };
    active.current = attempt;
    setState({ status: "signing-in" });
    const pending = AbortSignal.any([signal, attempt.controller.signal]);

    try {
      const { accessToken } = await api.login(credentials, pending);
      const expiresAt = readExpiry(accessToken);
      if (expiresAt === null) throw new ApiError("invalid-response");
      pending.throwIfAborted();
      if (active.current !== attempt) return;
      if (expiresAt <= Date.now()) {
        clearSession("expired");
        return;
      }

      const profile = await api.profile(accessToken, pending).catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 401) return null;
        throw error;
      });
      pending.throwIfAborted();
      if (active.current !== attempt) return;
      if (!profile || expiresAt <= Date.now()) {
        clearSession("expired");
        return;
      }

      attempt.token = accessToken;
      attempt.expiresAt = expiresAt;
      setState({ status: "signed-in", profile, expiresAt });
    } catch (error) {
      if (active.current === attempt) clearSession();
      throw error;
    }
  }, [clearSession]);

  const expiresAt = state.status === "signed-in" ? state.expiresAt : null;
  useEffect(() => {
    if (expiresAt === null) return;
    const session = active.current;
    const expireIfDue = () => {
      if (active.current === session && Date.now() >= expiresAt) clearSession("expired");
    };
    const timer = window.setTimeout(expireIfDue, Math.max(0, expiresAt - Date.now()));
    window.addEventListener("focus", expireIfDue);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", expireIfDue);
    };
  }, [expiresAt, clearSession]);

  const loadMonitors = useCallback(async (signal: AbortSignal) => {
    const session = active.current;
    if (!session?.token || session.expiresAt === undefined) throw new ApiError("http", 401);
    if (session.expiresAt <= Date.now()) {
      clearSession("expired");
      throw new ApiError("http", 401);
    }

    const pending = AbortSignal.any([signal, session.controller.signal]);
    try {
      const result = await api.monitors(session.token, pending);
      pending.throwIfAborted();
      return result;
    } catch (error) {
      if (active.current === session && error instanceof ApiError && error.status === 401) {
        clearSession("expired");
      }
      throw error;
    }
  }, [clearSession]);

  return (
    <AuthContext.Provider value={{ state, signIn, signOut, loadMonitors }}>
      {children}
    </AuthContext.Provider>
  );
}
