import "./App.css";
import DatabaseStatus from "./components/DatabaseStatus";
import { useHealthCheck } from "./hooks/useHealthCheck";

interface HealthResponse {
  status: string;
  service: string;
  version: string;
  timestamp: string;
}

function App() {
  const { state, retry } = useHealthCheck<HealthResponse>(
    "http://127.0.0.1:5000/api/health"
  );
  const loading = state.status === "loading";
  const health = state.status === "success" ? state.data : null;

  return (
    <main className="container">
      <p className="subtitle">
        PERSONAL PROJECT — V0.1.0
      </p>

      <h1>API Monitoring Platform</h1>

      <p>Monitor API availability and performance.</p>

      <section className="status-card">
        <h2>Backend Health Check</h2>

        {loading && <p>Checking server...</p>}

        {state.status === "error" && (
          <p className="offline">Unable to connect to backend server</p>
        )}

        {health && (
          <>
            <p className="online">
              ● Server Status: {health.status}
            </p>

            <p>Service: {health.service}</p>

            <p>Version: {health.version}</p>

            <p>
              Last Checked:{" "}
              {new Date(
                health.timestamp
              ).toLocaleString()}
            </p>
          </>
        )}

        <button
          onClick={retry}
          disabled={loading}
        >
          {loading ? "Checking..." : "Check Again"}
        </button>
      </section>

      <DatabaseStatus />
      
    </main>
  );
}

export default App;
