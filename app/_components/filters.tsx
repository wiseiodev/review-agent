"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useId, useRef, useState, useTransition } from "react";
import { GRAINS, PERIODS } from "../_lib/filters";

type Change = Record<string, string | string[] | null>;

// The newest change that the page does not show yet, and the URL that it
// started from. A change of another filter adds to it.
let newest: { shown: string; query: string } | null = null;

/**
 * Changes the filters in the URL, which loads the page again. Until the new
 * numbers are there, the page shows the old ones dimmed (globals.css).
 */
export function useFilterChange() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const shown = `${pathname}?${params}`;
  const [pending, start] = useTransition();
  useEffect(() => {
    if (newest?.shown !== shown) newest = null;
    return () => {
      newest = null;
    };
  }, [shown]);
  useEffect(() => {
    document.documentElement.toggleAttribute("data-loading", pending);
    return () => document.documentElement.removeAttribute("data-loading");
  }, [pending]);
  // `current` holds values that the page shows and the URL can have otherwise.
  return (change: Change, current: Change = {}) => {
    const query = new URLSearchParams(newest?.query ?? params);
    // Another selection starts at its first page.
    const entries = {
      page: null,
      ...(newest ? {} : current),
      ...change,
    };
    for (const [key, value] of Object.entries(entries)) {
      query.delete(key);
      for (const item of value === null ? [] : [value].flat()) {
        query.append(key, item);
      }
    }
    newest = { shown, query: query.toString() };
    start(() =>
      router.replace(query.size ? `${pathname}?${query}` : pathname, {
        scroll: false,
      }),
    );
  };
}

export function FilterSelect({
  label,
  name,
  value,
  fallback,
  options,
}: {
  label: string;
  name: string;
  value: string;
  // The value that the URL leaves out.
  fallback: string;
  options: Readonly<Record<string, string>>;
}) {
  const change = useFilterChange();
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(event) => {
        const next = event.currentTarget.value;
        change({ [name]: next === fallback ? null : next });
      }}
    >
      {Object.entries(options).map(([key, text]) => (
        <option key={key} value={key}>
          {text}
        </option>
      ))}
    </select>
  );
}

// A menu of checkboxes. No checked box means every option.
function CheckMenu({
  name,
  all,
  many,
  options,
  selected,
}: {
  name: string;
  all: string;
  many: string;
  options: string[];
  selected: string[];
}) {
  const change = useFilterChange();
  const id = useId();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    const close = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  // A second click can come before the page answers the first one.
  const [chosen, setChosen] = useState(selected);
  const [shown, setShown] = useState(selected);
  if (shown.join() !== selected.join()) {
    setShown(selected);
    setChosen(selected);
  }
  const choose = (next: string[]) => {
    setChosen(next);
    change({ [name]: next });
  };
  const text =
    chosen.length === 0
      ? all
      : chosen.length === 1
        ? chosen[0]
        : `${chosen.length} ${many}`;
  return (
    <div className="menu" ref={box}>
      <button
        ref={button}
        type="button"
        className="select"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        <span>{text}</span>
      </button>
      {open && (
        <fieldset id={id} className="menu-list">
          <legend className="visually-hidden">{many}</legend>
          <label>
            <input
              type="checkbox"
              checked={chosen.length === 0}
              onChange={() => choose([])}
            />
            {all}
          </label>
          {options.map((option) => (
            <label key={option}>
              <input
                type="checkbox"
                checked={chosen.includes(option)}
                onChange={() =>
                  choose(
                    chosen.includes(option)
                      ? chosen.filter((c) => c !== option)
                      : [...chosen, option],
                  )
                }
              />
              <span className="wrap">{option}</span>
            </label>
          ))}
        </fieldset>
      )}
    </div>
  );
}

function DateField({
  label,
  value,
  onDate,
}: {
  label: string;
  value: string;
  onDate: (value: string) => void;
}) {
  return (
    <input
      type="date"
      aria-label={label}
      defaultValue={value}
      key={value}
      onChange={(event) => {
        if (event.currentTarget.value) onDate(event.currentTarget.value);
      }}
    />
  );
}

export function Filters({
  period,
  grain,
  from,
  to,
  repos,
  authors,
  selectedRepos,
  selectedAuthors,
}: {
  period: string;
  // Null on a page without a time chart.
  grain: string | null;
  from: string;
  to: string;
  repos: string[];
  authors: string[];
  selectedRepos: string[];
  selectedAuthors: string[];
}) {
  const change = useFilterChange();
  return (
    <search className="filters" aria-label="Filters">
      <select
        aria-label="Period"
        value={period}
        onChange={(event) => {
          const next = event.currentTarget.value;
          change(
            next === "custom"
              ? { period: next, from, to }
              : { period: next, from: null, to: null },
          );
        }}
      >
        {Object.entries(PERIODS).map(([key, text]) => (
          <option key={key} value={key}>
            {text}
          </option>
        ))}
      </select>
      {period === "custom" && (
        <>
          <DateField
            label="From"
            value={from}
            onDate={(value) => change({ from: value }, { from, to })}
          />
          <DateField
            label="To"
            value={to}
            onDate={(value) => change({ to: value }, { from, to })}
          />
        </>
      )}
      {grain && (
        <FilterSelect
          label="Chart columns"
          name="by"
          value={grain}
          fallback="day"
          options={GRAINS}
        />
      )}
      <CheckMenu
        name="repo"
        all="All repositories"
        many="repositories"
        options={repos}
        selected={selectedRepos}
      />
      <CheckMenu
        name="author"
        all="All authors"
        many="authors"
        options={authors}
        selected={selectedAuthors}
      />
    </search>
  );
}

/** A search box that changes the URL when the person stops typing. */
export function FilterSearch({
  name,
  value,
  label,
}: {
  name: string;
  value: string;
  label: string;
}) {
  const change = useFilterChange();
  const [text, setText] = useState(value);
  // The search that the URL has or gets. Another value comes from outside this
  // box, such as a link, so the box shows it.
  const [sent, setSent] = useState(value);
  const [shown, setShown] = useState(value);
  if (shown !== value) {
    setShown(value);
    if (value !== sent) {
      setSent(value);
      setText(value);
    }
  }
  useEffect(() => {
    const next = text.trim();
    if (next === sent.trim()) return;
    const timer = setTimeout(() => {
      setSent(next);
      change({ [name]: next || null });
    }, 300);
    return () => clearTimeout(timer);
  }, [text, sent, name, change]);
  return (
    <input
      type="search"
      aria-label={label}
      placeholder={label}
      value={text}
      onChange={(event) => setText(event.currentTarget.value)}
    />
  );
}
