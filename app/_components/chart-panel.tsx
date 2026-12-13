"use client";

import Link from "next/link";
import { type ReactNode, useId, useState } from "react";
import type { Measure } from "../_lib/chart";
import { Plot } from "./plot";

/**
 * One chart of the analytics: a measure that the person can change, its value
 * for the period, its plot, and its ranking. `children` replaces the ranking,
 * and a panel without a ranking title has none.
 */
export function ChartPanel({
  title,
  note,
  measures,
  rankingTitle,
  empty,
  wide,
  children,
}: {
  title: string;
  note: string;
  measures: Measure[];
  rankingTitle?: string;
  empty: string;
  wide?: boolean;
  children?: ReactNode;
}) {
  const id = useId();
  const [key, setKey] = useState(measures[0].key);
  const measure = measures.find((m) => m.key === key) ?? measures[0];
  const { chart, ranking, more, delta } = measure;
  // Bars have a series for each name that has rows, also when every value of it
  // is unknown. A line always has its one series.
  const hasData =
    chart.kind === "bars"
      ? chart.series.length > 0
      : chart.series.some((s) => s.values.some((v) => v !== null));

  return (
    <section
      className={wide ? "panel wide" : "panel"}
      aria-labelledby={`${id}-title`}
    >
      <div className="panel-head">
        <h2 id={`${id}-title`}>{title}</h2>
        {measures.length > 1 && (
          <select
            aria-label={`Measure for ${title}`}
            value={measure.key}
            onChange={(event) => setKey(event.currentTarget.value)}
          >
            {measures.map((m) => (
              <option key={m.key} value={m.key}>
                {m.label}
              </option>
            ))}
          </select>
        )}
      </div>
      <p className="panel-value">
        <strong>{measure.value}</strong>
        {delta && (
          <span className={`delta ${delta.tone}`}>
            {delta.text}
            <span className="visually-hidden"> from the period before</span>
          </span>
        )}
        {measure.detail && <span className="muted">{measure.detail}</span>}
      </p>
      {hasData ? (
        <Plot chart={chart} label={`${title}, ${measure.label}`} wide={wide} />
      ) : (
        <p className="empty plot-empty">{empty}</p>
      )}
      <p className="panel-note">{note}</p>
      {rankingTitle && (
        <div className="panel-foot">
          <h3>{rankingTitle}</h3>
          {children ??
            (ranking.length > 0 ? (
              <ol className="ranking">
                {ranking.map((row) => (
                  <li key={row.name}>
                    <span className="wrap">
                      {row.href ? (
                        <Link href={row.href} className="rows-link">
                          {row.name}
                        </Link>
                      ) : (
                        row.name
                      )}
                    </span>
                    <span className="number">
                      {row.sample && <small>{row.sample}</small>}
                      {row.value}
                    </span>
                  </li>
                ))}
                {more > 0 && (
                  <li className="muted">
                    <span>and {more} more</span>
                  </li>
                )}
              </ol>
            ) : (
              <p className="muted">Nothing to rank in this period.</p>
            ))}
        </div>
      )}
    </section>
  );
}
