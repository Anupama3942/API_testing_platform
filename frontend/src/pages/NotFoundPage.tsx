import { Link } from "react-router";
import { useAuth } from "../auth/auth-context";
import Brand from "../components/Brand";

export default function NotFoundPage() {
  const { state } = useAuth();
  const signedIn = state.status === "signed-in";
  return (
    <div className="auth-layout">
      <header className="public-header"><Brand /></header>
      <main className="auth-main">
        <section className="auth-panel">
          <h1>Page not found</h1>
          <p className="auth-caption">This address does not match a page in API Monitoring.</p>
          <Link className="button button-primary" to={signedIn ? "/dashboard" : "/login"}>
            {signedIn ? "Go to overview" : "Go to sign in"}
          </Link>
        </section>
      </main>
    </div>
  );
}
