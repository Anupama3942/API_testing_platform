import type { ReactNode } from "react";
import Icon from "./Icon";

interface HealthCardProps {
  title: string;
  icon: "api" | "database";
  state: "loading" | "available" | "unavailable" | "error";
  description?: ReactNode;
  retry: () => void;
}

const labels = {
  loading: "Checking…",
  available: "Operational",
  unavailable: "Unavailable",
  error: "Check failed",
} as const;

export default function HealthCard({ title, icon, state, description, retry }: HealthCardProps) {
  return (
    <section className="metric-panel" aria-label={title}>
      <div className="metric-heading">
        <h2><Icon name={icon} /> {title}</h2>
        <button type="button" className="icon-button" aria-label={`Retry ${title.toLowerCase()}`}
          onClick={retry} disabled={state === "loading"}><Icon name="refresh" /></button>
      </div>
      <div className="metric-content" aria-live="polite">
        <p className={`metric-status health-${state}`}>
          <span className="status-dot" aria-hidden="true" />{labels[state]}
        </p>
        <p className="secondary metric-description">
          {state === "loading" ? "Waiting for a response" : description}
        </p>
      </div>
    </section>
  );
}
