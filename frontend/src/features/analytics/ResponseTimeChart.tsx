import { useId, useState } from "react";
import type { AnalyticsRange, AnalyticsSeriesPoint, CheckSource } from "../../api/contracts";
import {
  formatBucketDetail,
  formatBucketTick,
  formatMs,
  formatObservedRate,
  getLocalTimeZoneLabel,
  provenanceShortLabel,
  rangeLabel,
} from "./analyticsDisplay";

const CHART_WIDTH = 720;
const CHART_HEIGHT = 240;
const PAD_LEFT = 56;
const PAD_RIGHT = 20;
const PAD_TOP = 18;
const PAD_BOTTOM = 38;
const PLOT_WIDTH = CHART_WIDTH - PAD_LEFT - PAD_RIGHT;
const PLOT_HEIGHT = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;

function niceCeil(value: number): number {
  if (value <= 10) return 10;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const scaled = value / magnitude;
  if (scaled <= 2) return 2 * magnitude;
  if (scaled <= 5) return 5 * magnitude;
  return 10 * magnitude;
}

function buildLinePath(
  points: readonly AnalyticsSeriesPoint[],
  getValue: (point: AnalyticsSeriesPoint) => number | null,
  xFor: (index: number) => number,
  yFor: (value: number) => number,
): string {
  let path = "";
  let drawing = false;
  for (let i = 0; i < points.length; i++) {
    const value = getValue(points[i]);
    if (value === null) {
      drawing = false;
      continue;
    }
    const x = xFor(i).toFixed(1);
    const y = yFor(value).toFixed(1);
    path += drawing ? ` L ${x} ${y}` : `${path ? " " : ""}M ${x} ${y}`;
    drawing = true;
  }
  return path;
}

function isolatedDots(
  points: readonly AnalyticsSeriesPoint[],
  getValue: (point: AnalyticsSeriesPoint) => number | null,
  xFor: (index: number) => number,
  yFor: (value: number) => number,
) {
  const dots: { key: string; cx: number; cy: number }[] = [];
  for (let i = 0; i < points.length; i++) {
    const value = getValue(points[i]);
    if (value === null) continue;
    const prevNull = i === 0 || getValue(points[i - 1]) === null;
    const nextNull = i === points.length - 1 || getValue(points[i + 1]) === null;
    if (prevNull && nextNull) {
      dots.push({ key: points[i].bucketStart, cx: xFor(i), cy: yFor(value) });
    }
  }
  return dots;
}

export default function ResponseTimeChart({
  series,
  range,
  source,
  loading,
}: {
  series?: AnalyticsSeriesPoint[];
  range: AnalyticsRange;
  source: CheckSource;
  loading: boolean;
}) {
  const [showTable, setShowTable] = useState(false);
  const titleId = useId();
  const tableId = useId();
  const captionId = useId();
  const timeZone = getLocalTimeZoneLabel();
  const nonLive = source !== "LIVE";

  const measuredPoints = series?.filter((point) => point.avgResponseTimeMs !== null || point.p95ResponseTimeMs !== null) ?? [];
  const hasLatency = measuredPoints.length > 0;

  let maxValue = 10;
  if (series) {
    for (const point of series) {
      if (point.avgResponseTimeMs !== null) maxValue = Math.max(maxValue, point.avgResponseTimeMs);
      if (point.p95ResponseTimeMs !== null) maxValue = Math.max(maxValue, point.p95ResponseTimeMs);
    }
  }
  const yMax = niceCeil(maxValue);
  const xFor = (index: number) => {
    if (!series || series.length <= 1) return PAD_LEFT + PLOT_WIDTH / 2;
    return PAD_LEFT + (index / (series.length - 1)) * PLOT_WIDTH;
  };
  const yFor = (value: number) => PAD_TOP + PLOT_HEIGHT - (value / yMax) * PLOT_HEIGHT;

  const yTicks = [0, yMax / 2, yMax];
  const tickIndices = series && series.length > 0
    ? Array.from(new Set([
        0,
        Math.floor((series.length - 1) * 0.33),
        Math.floor((series.length - 1) * 0.66),
        series.length - 1,
      ]))
    : [];

  const peakP95 = series
    ? series.reduce<number | null>(
        (max, point) => point.p95ResponseTimeMs !== null && (max === null || point.p95ResponseTimeMs > max)
          ? point.p95ResponseTimeMs
          : max,
        null,
      )
    : null;

  const avgPath = series ? buildLinePath(series, (p) => p.avgResponseTimeMs, xFor, yFor) : "";
  const p95Path = series ? buildLinePath(series, (p) => p.p95ResponseTimeMs, xFor, yFor) : "";
  const avgDots = series ? isolatedDots(series, (p) => p.avgResponseTimeMs, xFor, yFor) : [];
  const p95Dots = series ? isolatedDots(series, (p) => p.p95ResponseTimeMs, xFor, yFor) : [];

  return (
    <section className="table-panel analytics-chart-panel" aria-labelledby="chart-section-heading">
      <div className="section-heading">
        <div>
          <h2 id="chart-section-heading">Response time trend</h2>
          <p className="secondary">
            Average and P95 measured durations ({rangeLabel(range)} · {provenanceShortLabel(source)} · {timeZone}).
          </p>
        </div>
        {series && series.length > 0 && (
          <button
            type="button"
            className="button button-secondary"
            aria-expanded={showTable}
            aria-controls={tableId}
            onClick={() => setShowTable((open) => !open)}
          >
            {showTable ? "Hide data table" : "Show data table"}
          </button>
        )}
      </div>

      {loading && <p className="table-message" role="status">Loading response time trend…</p>}

      {!loading && (!series || !hasLatency) && (
        <div className="table-message" role="status">
          <strong>No measured response times in this window</strong>
          <p className="secondary">
            {source === "LIVE"
              ? "Timeouts, network failures, and empty intervals leave gaps and are not plotted as 0 ms."
              : `No measured ${source === "SIMULATED" ? "simulated" : "unknown legacy"} response times exist for the selected range.`}
          </p>
        </div>
      )}

      {!loading && series && hasLatency && (
        <figure className="chart-figure">
          <div className="chart-legend" aria-hidden="true">
            <span className="legend-item">
              <span className={`legend-swatch ${nonLive ? "legend-avg-nonlive" : "legend-avg-live"}`} />
              Average (ms)
            </span>
            <span className="legend-item">
              <span className={`legend-swatch ${nonLive ? "legend-p95-nonlive" : "legend-p95-live"}`} />
              P95 (ms)
            </span>
          </div>

          <svg
            className="chart-svg"
            viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
            role="img"
            aria-labelledby={titleId}
          >
            <title id={titleId}>
              {`Response time trend for ${rangeLabel(range)} (${provenanceShortLabel(source)}): ${measuredPoints.length} of ${series.length} buckets have measured durations. Peak P95 is ${formatMs(peakP95)}. Empty or timeout-only buckets are shown as gaps.`}
            </title>

            {yTicks.map((tick) => {
              const y = yFor(tick);
              return (
                <g key={tick}>
                  <line
                    x1={PAD_LEFT}
                    y1={y}
                    x2={CHART_WIDTH - PAD_RIGHT}
                    y2={y}
                    className="chart-gridline"
                  />
                  <text
                    x={PAD_LEFT - 8}
                    y={y + 4}
                    textAnchor="end"
                    className="chart-axis-text"
                  >
                    {Math.round(tick)} ms
                  </text>
                </g>
              );
            })}

            {tickIndices.map((index) => (
              <text
                key={series[index].bucketStart}
                x={xFor(index)}
                y={CHART_HEIGHT - 12}
                textAnchor={index === 0 ? "start" : index === series.length - 1 ? "end" : "middle"}
                className="chart-axis-text"
              >
                {formatBucketTick(series[index].bucketStart, range)}
              </text>
            ))}

            {p95Path && (
              <path
                d={p95Path}
                className={`chart-line chart-line-p95 ${nonLive ? "chart-line-nonlive" : ""}`}
                fill="none"
                strokeDasharray={nonLive ? "6 4" : undefined}
              />
            )}
            {avgPath && (
              <path
                d={avgPath}
                className={`chart-line chart-line-avg ${nonLive ? "chart-line-nonlive-accent" : ""}`}
                fill="none"
                strokeDasharray={nonLive ? "4 3" : undefined}
              />
            )}
            {p95Dots.map((dot) => (
              <circle
                key={`p95-${dot.key}`}
                cx={dot.cx}
                cy={dot.cy}
                r="3.2"
                className={`chart-dot-p95 ${nonLive ? "chart-dot-nonlive" : ""}`}
              />
            ))}
            {avgDots.map((dot) => (
              <circle
                key={`avg-${dot.key}`}
                cx={dot.cx}
                cy={dot.cy}
                r="3.2"
                className={`chart-dot-avg ${nonLive ? "chart-dot-nonlive-accent" : ""}`}
              />
            ))}
          </svg>

          <figcaption className="secondary chart-caption">
            {nonLive
              ? `Dashed lines denote ${source === "SIMULATED" ? "simulated fixture" : "unknown legacy"} records—not real endpoint latency. `
              : "Solid lines show LIVE-recorded response durations (unattested). "}
            Gaps indicate buckets with no measured response times (no checks, timeouts, or network failures).
          </figcaption>
        </figure>
      )}

      {!loading && series && series.length > 0 && showTable && (
        <div
          id={tableId}
          tabIndex={0}
          role="region"
          aria-labelledby={captionId}
          className="analytics-table-wrapper"
        >
          <table className="analytics-table chart-data-table">
            <caption id={captionId} className="sr-only">
              Bucketed response time and observed check success rate data for {rangeLabel(range)} ({provenanceShortLabel(source)})
            </caption>
            <thead>
              <tr>
                <th scope="col">Bucket start ({timeZone})</th>
                <th scope="col">Checks</th>
                <th scope="col">Observed success rate</th>
                <th scope="col">Avg latency</th>
                <th scope="col">P95 latency</th>
                <th scope="col">Latency samples</th>
              </tr>
            </thead>
            <tbody>
              {series.map((point) => (
                <tr key={point.bucketStart}>
                  <th scope="row">{formatBucketDetail(point.bucketStart, range)}</th>
                  <td>{point.totalChecks}</td>
                  <td>{formatObservedRate(point.observedSuccessRate)}</td>
                  <td>{formatMs(point.avgResponseTimeMs)}</td>
                  <td>{formatMs(point.p95ResponseTimeMs)}</td>
                  <td>{point.latencySampleCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
