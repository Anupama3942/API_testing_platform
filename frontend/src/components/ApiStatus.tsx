import { api } from "../api/client";
import { useRequest } from "../hooks/useRequest";
import HealthCard from "./HealthCard";

export default function ApiStatus() {
  const { state, retry } = useRequest(api.platformHealth);
  return (
    <HealthCard title="Platform API" icon="api" retry={retry}
      state={state.status === "success" ? "available" : state.status}
      description={state.status === "success"
        ? `Version ${state.data.version}`
        : "Could not reach the platform API."} />
  );
}
