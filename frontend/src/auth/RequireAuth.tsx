import { useEffect } from "react";
import { Outlet, useLocation, useNavigate } from "react-router";
import { useAuth } from "./auth-context";

export default function RequireAuth() {
  const { state } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const signedIn = state.status === "signed-in";

  // Back can revisit the protected route before the login page has rendered.
  useEffect(() => {
    if (!signedIn) void navigate("/login", { replace: true });
  }, [location, navigate, signedIn]);

  return signedIn ? <Outlet /> : null;
}
