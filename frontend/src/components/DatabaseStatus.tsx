import { api } from "../api/client";
import { useRequest } from "../hooks/useRequest";
import HealthCard from "./HealthCard";

export default function DatabaseStatus() {
  const { state, retry } = useRequest(api.databaseHealth);
  if (state.status === "success") {
    return (
      <HealthCard title="Database connection" icon="database" retry={retry}
        state={state.data.status === "UP" ? "available" : "unavailable"}
        description={state.data.status === "UP"
          ? `Database probe time: ${state.data.responseTime} ms`
          : "PostgreSQL is disconnected."} />
    );
  }
  return <HealthCard title="Database connection" icon="database" retry={retry}
    state={state.status} description="Could not check the database connection." />;
}
