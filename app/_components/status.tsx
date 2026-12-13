import { statusLabel } from "../_lib/format";

// Each state names itself in text. The color only repeats it.
const TONES: Record<string, string> = {
  completed: "green",
  fixed: "green",
  running: "blue",
  open: "amber",
  failed: "red",
  cancelled: "red",
  escaped: "red",
  success: "green",
  failure: "red",
};

export function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`badge ${TONES[status] ?? ""}`}>
      {statusLabel(status)}
    </span>
  );
}

const SEVERITY_TONES = { high: "red", medium: "amber", low: "" } as const;

export function SeverityBadge({
  severity,
}: {
  severity: keyof typeof SEVERITY_TONES;
}) {
  return (
    <span className={`badge ${SEVERITY_TONES[severity]}`}>
      {severity[0].toUpperCase() + severity.slice(1)}
    </span>
  );
}
