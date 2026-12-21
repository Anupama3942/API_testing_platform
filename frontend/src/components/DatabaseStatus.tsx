import { useEffect, useState } from "react";

interface DatabaseHealth {
  status: string;
  database: string;
  connection: string;
  responseTime?: number;
  unit?: string;
}

export default function DatabaseStatus() {
  const [health, setHealth] =
    useState<DatabaseHealth | null>(null);

  const [loading, setLoading] = useState(true);

  async function checkDatabase() {
    setLoading(true);
    setHealth(null);

    try {
      const response = await fetch(
        "http://127.0.0.1:5000/api/health/database",
        {
          signal: AbortSignal.timeout(5000),
        }
      );

      if (!response.ok) {
        throw new Error("Database unavailable");
      }

      const data: DatabaseHealth =
        await response.json();

      setHealth(data);
    } catch {
      setHealth(null);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void checkDatabase();
  }, []);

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
        onClick={checkDatabase}
        disabled={loading}
      >
        {loading ? "Checking..." : "Check Database"}
      </button>
    </section>
  );
}