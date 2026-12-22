import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { api, ApiError } from "../api/client";
import { useAuth } from "../auth/auth-context";
import Brand from "../components/Brand";
import Icon from "../components/Icon";

type Field = "name" | "email" | "password";
type Errors = Partial<Record<Field, string>>;

function formError(error: unknown, registering: boolean): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return "The email or password is incorrect.";
    if (error.status === 409) return "An account already uses this email. Try signing in.";
    if (error.status === 429) return "Too many attempts. Try again later.";
    if (error.status === 400) return "Check the details you entered and try again.";
    if (error.kind === "network" || error.kind === "timeout") {
      return "Could not reach the API. Check your connection and try again.";
    }
  }
  return registering ? "Could not create an account. Try again." : "Could not sign in. Try again.";
}

export default function AuthPage({ mode }: { mode: "login" | "register" }) {
  const registering = mode === "register";
  const { state, signIn } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const active = useRef<AbortController | null>(null);

  useEffect(() => () => active.current?.abort(), []);

  const registered = !registering && location.state?.registered === true;
  const expired = !registering && state.status === "signed-out" && state.notice === "expired";

  function clearError(field: Field) {
    setErrors((previous) => ({ ...previous, [field]: undefined }));
    setError("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (active.current) return;
    setPasswordVisible(false);
    const cleanEmail = email.trim();
    const cleanName = name.trim();
    const next: Errors = {};
    if (registering && (cleanName.length < 2 || cleanName.length > 100)) {
      next.name = "Enter a name between 2 and 100 characters.";
    }
    if (cleanEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      next.email = "Enter a valid email address.";
    }
    if (!password) {
      next.password = "Enter your password.";
    } else if (registering && password.length < 12) {
      next.password = "Use at least 12 characters and at most 72 UTF-8 bytes.";
    } else if (new TextEncoder().encode(password).length > 72) {
      next.password = "Use at most 72 UTF-8 bytes.";
    }
    setErrors(next);
    setError("");
    const first = Object.keys(next)[0];
    if (first) {
      formRef.current?.querySelector<HTMLInputElement>(`[name="${first}"]`)?.focus();
      return;
    }

    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    try {
      if (registering) {
        await api.register({ name: cleanName, email: cleanEmail, password }, controller.signal);
        if (!controller.signal.aborted) navigate("/login", { replace: true, state: { registered: true } });
      } else {
        await signIn({ email: cleanEmail, password }, controller.signal);
      }
    } catch (failure) {
      if (!controller.signal.aborted) setError(formError(failure, registering));
    } finally {
      if (active.current === controller) active.current = null;
      if (!controller.signal.aborted) {
        setPassword("");
        setPending(false);
      }
    }
  }

  return (
    <div className="auth-layout">
      <header className="public-header"><Brand /></header>
      <main className="auth-main">
        <section className="auth-panel" aria-labelledby="auth-title">
          <h1 id="auth-title">{registering ? "Create an account" : "Sign in"}</h1>
          <p className="auth-caption">{registering ? "Set up your monitoring workspace." : "Access your monitoring overview."}</p>
          {registered && <p className="notice notice-success" role="status">Account created. Sign in to continue.</p>}
          {expired && <p className="notice notice-warning" role="status">Your session ended. Sign in again to continue.</p>}
          {error && <p className="notice notice-error" role="alert">{error}</p>}
          <form ref={formRef} noValidate onSubmit={(event) => void submit(event)} aria-busy={pending}>
            {registering && (
              <div className="field">
                <label htmlFor="name">Full name</label>
                <input id="name" name="name" autoComplete="name" value={name} required
                  aria-invalid={!!errors.name} aria-describedby={errors.name ? "name-error" : undefined}
                  onChange={(event) => { setName(event.target.value); clearError("name"); }} />
                {errors.name && <p id="name-error" className="field-error" role="alert">{errors.name}</p>}
              </div>
            )}
            <div className="field">
              <label htmlFor="email">Email address</label>
              <input id="email" name="email" type="email" autoComplete="username" autoCapitalize="none"
                spellCheck={false} value={email} required aria-invalid={!!errors.email}
                aria-describedby={errors.email ? "email-error" : undefined}
                onChange={(event) => { setEmail(event.target.value); clearError("email"); }} />
              {errors.email && <p id="email-error" className="field-error" role="alert">{errors.email}</p>}
            </div>
            <div className="field">
              <label htmlFor="password">Password</label>
              <div className="password-control">
                <input id="password" name="password" type={passwordVisible ? "text" : "password"} required value={password}
                  autoComplete={registering ? "new-password" : "current-password"} spellCheck={false}
                  autoCapitalize="none" aria-invalid={!!errors.password}
                  aria-describedby={errors.password ? "password-error" : registering ? "password-hint" : undefined}
                  onChange={(event) => { setPassword(event.target.value); clearError("password"); }} />
                <button type="button" className="button button-secondary" aria-controls="password" disabled={pending}
                  onClick={() => setPasswordVisible((visible) => !visible)}>
                  {passwordVisible ? "Hide" : "Show"}<span className="sr-only"> password</span>
                </button>
              </div>
              {errors.password
                ? <p id="password-error" className="field-error" role="alert">{errors.password}</p>
                : registering && <p id="password-hint" className="secondary">Use at least 12 characters.</p>}
            </div>
            <button className="button button-primary auth-submit" type="submit" disabled={pending}>
              {pending ? registering ? "Creating account…" : "Signing in…" : registering ? "Create account" : "Sign in"}
              {!pending && <Icon name="arrowRight" />}
            </button>
          </form>
        </section>
        <p className="auth-switch">
          {registering ? "Already have an account?" : "New to API Monitoring?"}{" "}
          <Link to={registering ? "/login" : "/register"}>{registering ? "Sign in" : "Create an account"}</Link>
        </p>
      </main>
    </div>
  );
}
