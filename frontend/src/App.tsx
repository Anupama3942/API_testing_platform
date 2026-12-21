import { useEffect, useState } from "react";
import "./App.css";
import DatabaseStatus from "./components/DatabaseStatus";

interface HealthResponse {
  status: string;
  service: string;
  version: string;
  timestamp: string;
}

function App() {
  const [health, setHealth] =
    useState<HealthResponse | null>(null);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  async function checkHealth() {
    setLoading(true);
    setError("");
    setHealth(null);

    try {
      const response = await fetch(
        "http://127.0.0.1:5000/api/health",
        { signal: AbortSignal.timeout(5000) }
      );

      if (!response.ok) {
        throw new Error("API request failed");
      }

      const data: HealthResponse =
        await response.json();

      setHealth(data);
    } catch {
      setError("Unable to connect to backend server");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void checkHealth();
  }, []);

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

        {!loading && error && (
          <p className="offline">{error}</p>
        )}

        {!loading && health && (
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
          onClick={checkHealth}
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