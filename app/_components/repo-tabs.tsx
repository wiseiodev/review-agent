import Link from "next/link";

// Links, so a modified click opens a repository in a new tab.
export function RepoTabs({
  path,
  repos,
  current,
}: {
  path: string;
  repos: string[];
  current: string;
}) {
  return (
    <nav aria-label="Repository" className="tabs">
      {repos.map((repo) => (
        <Link
          key={repo}
          href={`${path}?repo=${encodeURIComponent(repo)}`}
          aria-current={repo === current ? "page" : undefined}
        >
          {repo}
        </Link>
      ))}
    </nav>
  );
}

// Up and down buttons for one row of an ordered list.
export function MoveButtons({
  action,
  id,
  repo,
  first,
  last,
  label,
  area,
}: {
  action: (form: FormData) => Promise<void>;
  id: string;
  repo: string;
  first: boolean;
  last: boolean;
  label: string;
  area?: string;
}) {
  return (
    <form action={action} className="row-actions">
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="repo" value={repo} />
      {area !== undefined && <input type="hidden" name="area" value={area} />}
      <button
        type="submit"
        name="direction"
        value="up"
        className="button quiet small"
        disabled={first}
        aria-label={`Move ${label} up`}
      >
        Up
      </button>
      <button
        type="submit"
        name="direction"
        value="down"
        className="button quiet small"
        disabled={last}
        aria-label={`Move ${label} down`}
      >
        Down
      </button>
    </form>
  );
}

export function RetireButton({
  action,
  id,
  repo,
  retire,
  label,
  area,
}: {
  action: (form: FormData) => Promise<void>;
  id: string;
  repo: string;
  retire: "retire" | "restore";
  label: string;
  area?: string;
}) {
  return (
    <form action={action}>
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="repo" value={repo} />
      {area !== undefined && <input type="hidden" name="area" value={area} />}
      <input type="hidden" name="retire" value={retire} />
      <button
        type="submit"
        className={`button quiet small ${retire === "retire" ? "danger" : ""}`}
        aria-label={`${retire === "retire" ? "Retire" : "Restore"} ${label}`}
      >
        {retire === "retire" ? "Retire" : "Restore"}
      </button>
    </form>
  );
}
