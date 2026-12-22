import { useHealthCheck } from "../hooks/useHealthCheck";

interface DatabaseHealth {
  status: string;
  database: string;
  connection: string;
  responseTime?: number;
  unit?: string;
}

export default function DatabaseStatus() {
  const { state, retry } = useHealthCheck<DatabaseHealth>(
    "http://127.0.0.1:5000/api/health/database"
  );
  const loading = state.status === "loading";
  const health = state.status === "success" ? state.data : null;

  return (
    <section className="status-card">
      <h2>Database Health Check</h2>

      {loading ? (
        <p>Checking database...</p>
      ) : health ? (
        <>
          <p className="online">
            ● Database: {health.status}
          </p>

          <p>Engine: {health.database}</p>

          <p>Connection: {health.connection}</p>

          <p>
            Response Time: {health.responseTime}{" "}
            {health.unit}
          </p>
        </>
      ) : (
        <p className="offline">
          Database health check unavailable
        </p>
      )}

      <button
        onClick={retry}
        disabled={loading}
      >
        {loading ? "Checking..." : "Check Database"}
      </button>
    </section>
  );
}
