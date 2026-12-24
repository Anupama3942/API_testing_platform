import type { AnalyticsRange } from "../../api/contracts";

const rangeOptions: readonly { value: AnalyticsRange; label: string }[] = [
  { value: "24h", label: "24 hours" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
];

export default function TimeRangeSelector({
  value,
  onChange,
}: {
  value: AnalyticsRange;
  onChange: (next: AnalyticsRange) => void;
}) {
  return (
    <fieldset className="analytics-segmented">
      <legend>Time range</legend>
      <div className="segmented-group">
        {rangeOptions.map((option) => (
          <button
            key={option.value}
            type="button"
            className="segmented-button"
            aria-pressed={value === option.value}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </fieldset>
  );
}
