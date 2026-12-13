import { isModelId, MODEL_NAMES } from "../../agent/lib/models";

export const REASONING = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
} as const;

export const modelName = (id: string | null) =>
  id ? (isModelId(id) ? MODEL_NAMES[id] : id) : "Unknown";

export function usd(value: number | null): string {
  if (value === null) return "Not priced";
  if (value > 0 && value < 0.01) return "<$0.01";
  return value.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

export function duration(seconds: number | null): string {
  if (seconds === null) return "—";
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export const secondsBetween = (start: Date, end: Date | null) =>
  end ? (end.getTime() - start.getTime()) / 1000 : null;

const dateTime = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export const utc = (date: Date | null) =>
  date ? `${dateTime.format(date)} UTC` : "—";

const date = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
  year: "numeric",
});

export const day = (value: Date) => date.format(value);

export const shortSha = (sha: string) => sha.slice(0, 7);

export const STATUS_LABELS: Record<string, string> = {
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  open: "Open",
  fixed: "Fixed",
  superseded: "Repeated later",
  escaped: "Escaped",
  dismissed: "Dismissed",
  // A check run's conclusion.
  success: "Passed",
  failure: "Blocked",
  neutral: "Neutral",
};

export const statusLabel = (status: string) => STATUS_LABELS[status] ?? status;
