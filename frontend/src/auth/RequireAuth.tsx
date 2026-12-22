import { Navigate, Outlet } from "react-router";
import { useAuth } from "./auth-context";

export default function RequireAuth() {
  const { state } = useAuth();
  return state.status === "signed-in" ? <Outlet /> : <Navigate to="/login" replace />;
}
