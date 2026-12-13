import { asc, eq } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { getDb } from "../../../agent/lib/db/client";
import { lessons } from "../../../agent/lib/db/schema";
import { Notice, one, type SearchParams } from "../../_components/notice";
import {
  MoveButtons,
  RepoTabs,
  RetireButton,
} from "../../_components/repo-tabs";
import { repoAccess, writable } from "../../_lib/access";
import {
  moveLesson,
  retireLesson,
  saveArea,
  saveLesson,
} from "../../_lib/actions";
import { utc } from "../../_lib/format";

export const metadata: Metadata = { title: "Lessons" };

type Lesson = typeof lessons.$inferSelect;

const SOURCES: Record<Lesson["source"], string> = {
  escape: "Escape",
  dismissal: "Dismissal",
  manual: "Added here",
};

function LessonText({ lesson }: { lesson: Lesson }) {
  if (lesson.kind === "checklist") return <p>{lesson.guard}</p>;
  return (
    <dl className="lesson">
      <dt>Trigger</dt>
      <dd>{lesson.trigger}</dd>
      <dt>Consequence</dt>
      <dd>{lesson.consequence}</dd>
      <dt>Guard</dt>
      <dd>{lesson.guard}</dd>
    </dl>
  );
}

// Edits one lesson. A new lesson in an area takes the area's name and globs. A
// lesson in a new area names both.
function LessonEditor({
  repo,
  area,
  lesson,
}: {
  repo: string;
  area: { name: string; globs: string[] } | null;
  lesson: Lesson | null;
}) {
  const page = `/memory?repo=${encodeURIComponent(repo)}${area ? `&area=${encodeURIComponent(area.name)}` : ""}`;
  return (
    <section aria-labelledby="editor" className="editor">
      <h2 id="editor">{lesson ? "Edit the lesson" : "Add a lesson"}</h2>
      <form action={saveLesson} className="form-grid">
        <input type="hidden" name="id" value={lesson?.id ?? "new"} />
        <input type="hidden" name="repo" value={repo} />
        {area ? (
          <>
            <input type="hidden" name="area" value={area.name} />
            <input
              type="hidden"
              name="areaGlobs"
              value={area.globs.join("\n")}
            />
          </>
        ) : (
          <>
            <div className="field">
              <label htmlFor="lesson-area">Area</label>
              <input id="lesson-area" name="area" required maxLength={200} />
            </div>
            <div className="field wide">
              <label htmlFor="lesson-globs">
                Area folders, one path glob on each line
              </label>
              <textarea
                id="lesson-globs"
                name="areaGlobs"
                required
                rows={3}
                className="mono"
              />
            </div>
          </>
        )}
        <div className="field">
          <label htmlFor="lesson-kind">Kind</label>
          <select
            id="lesson-kind"
            name="kind"
            defaultValue={lesson?.kind ?? "failure_mode"}
          >
            <option value="failure_mode">Failure mode</option>
            <option value="checklist">Checklist item</option>
          </select>
          <p className="hint">A checklist item uses only the guard.</p>
        </div>
        <div className="field wide">
          <label htmlFor="lesson-trigger">Trigger</label>
          <textarea
            id="lesson-trigger"
            name="trigger"
            rows={2}
            maxLength={2000}
            defaultValue={lesson?.trigger ?? ""}
          />
        </div>
        <div className="field wide">
          <label htmlFor="lesson-consequence">Consequence</label>
          <textarea
            id="lesson-consequence"
            name="consequence"
            rows={2}
            maxLength={2000}
            defaultValue={lesson?.consequence ?? ""}
          />
        </div>
        <div className="field wide">
          <label htmlFor="lesson-guard">Guard or checklist item</label>
          <textarea
            id="lesson-guard"
            name="guard"
            required
            rows={2}
            maxLength={2000}
            defaultValue={lesson?.guard}
          />
        </div>
        <div className="field wide">
          <label htmlFor="lesson-source">Source link</label>
          <input
            id="lesson-source"
            name="sourceRef"
            maxLength={500}
            defaultValue={lesson?.sourceRef ?? ""}
          />
          <p className="hint">A PR, an issue, or another reference.</p>
        </div>
        <div className="form-actions">
          <button type="submit" className="button">
            Save lesson
          </button>
          <Link href={page} className="button quiet">
            Cancel
          </Link>
        </div>
      </form>
    </section>
  );
}

function AreaIndex({ repo, rows }: { repo: string; rows: Lesson[] }) {
  const areas = new Map<string, { globs: string[]; active: Lesson[] }>();
  for (const lesson of rows) {
    const area = areas.get(lesson.area) ?? {
      globs: lesson.areaGlobs,
      active: [],
    };
    if (!lesson.retiredAt) area.active.push(lesson);
    areas.set(lesson.area, area);
  }
  if (areas.size === 0) {
    return (
      <p className="empty">
        No lessons yet. The memory issue seeds them, and you can add one here.
      </p>
    );
  }
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th scope="col">Area</th>
            <th scope="col">Folders</th>
            <th scope="col" className="number">
              Failure modes
            </th>
            <th scope="col" className="number">
              Checklist items
            </th>
          </tr>
        </thead>
        <tbody>
          {[...areas].map(([name, area]) => (
            <tr key={name}>
              <th scope="row">
                <Link
                  href={`/memory?repo=${encodeURIComponent(repo)}&area=${encodeURIComponent(name)}`}
                >
                  {name}
                </Link>
              </th>
              <td className="mono wrap">{area.globs.join(", ")}</td>
              <td className="number">
                {area.active.filter((l) => l.kind === "failure_mode").length}
              </td>
              <td className="number">
                {area.active.filter((l) => l.kind === "checklist").length}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default async function MemoryPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const repos = writable((await repoAccess()).repos);
  const query = await searchParams;
  const db = getDb();
  const repo = repos.find((r) => r === one(query.repo)) ?? repos[0];
  if (!repo) return <h1>Lessons</h1>;
  const rows = await db
    .select()
    .from(lessons)
    .where(eq(lessons.repo, repo))
    .orderBy(asc(lessons.position), asc(lessons.id));
  const areaName = one(query.area);
  const inArea = rows.filter((l) => l.area === areaName);
  const area =
    inArea.length > 0
      ? { name: inArea[0].area, globs: inArea[0].areaGlobs }
      : null;
  const active = inArea.filter((l) => !l.retiredAt);
  const retired = inArea.filter((l) => l.retiredAt);
  const edit = one(query.edit);
  const editing =
    edit === "new" ? null : (inArea.find((l) => l.id === edit) ?? undefined);
  const repoPage = `/memory?repo=${encodeURIComponent(repo)}`;
  const page = area
    ? `${repoPage}&area=${encodeURIComponent(area.name)}`
    : repoPage;

  return (
    <>
      <div className="page-head">
        {area && (
          <p>
            <Link href={repoPage}>All areas</Link>
          </p>
        )}
        <h1>{area ? area.name : "Lessons"}</h1>
        <p className="muted">
          {area
            ? "A review recalls these lessons, from the top, when its PR changes a file in this area."
            : "A review recalls the lessons for each area its PR changes."}
        </p>
      </div>
      {!area && <RepoTabs path="/memory" repos={repos} current={repo} />}
      <Notice notice={query.notice} error={query.error} />
      {editing !== undefined && (
        <LessonEditor repo={repo} area={area} lesson={editing} />
      )}
      {!area ? (
        <section aria-labelledby="areas">
          <div className="section-head">
            <h2 id="areas">Areas</h2>
            <Link href={`${repoPage}&edit=new`} className="button quiet">
              Add a lesson in a new area
            </Link>
          </div>
          <AreaIndex repo={repo} rows={rows} />
        </section>
      ) : (
        <>
          <section aria-labelledby="area-settings">
            <h2 id="area-settings">Area</h2>
            <form action={saveArea} className="form-grid">
              <input type="hidden" name="repo" value={repo} />
              <input type="hidden" name="area" value={area.name} />
              <div className="field">
                <label htmlFor="area-name">Name</label>
                <input
                  id="area-name"
                  name="name"
                  required
                  maxLength={200}
                  defaultValue={area.name}
                />
              </div>
              <div className="field wide">
                <label htmlFor="area-globs">
                  Folders, one path glob on each line
                </label>
                <textarea
                  id="area-globs"
                  name="areaGlobs"
                  required
                  rows={3}
                  className="mono"
                  defaultValue={area.globs.join("\n")}
                />
                <p className="hint">Saving changes every lesson in the area.</p>
              </div>
              <div className="form-actions">
                <button type="submit" className="button quiet">
                  Save area
                </button>
              </div>
            </form>
          </section>
          <section aria-labelledby="active">
            <div className="section-head">
              <h2 id="active">Active lessons</h2>
              <Link href={`${page}&edit=new`} className="button quiet">
                Add a lesson
              </Link>
            </div>
            {active.length === 0 ? (
              <p className="empty">
                No active lessons in this area. Restore one below or add one.
              </p>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col" className="number">
                        Order
                      </th>
                      <th scope="col">Lesson</th>
                      <th scope="col">Source</th>
                      <th scope="col">
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {active.map((lesson, i) => (
                      <tr key={lesson.id}>
                        <td className="number">{i + 1}</td>
                        <td>
                          <span className="cell-note">
                            {lesson.kind === "checklist"
                              ? "Checklist item"
                              : "Failure mode"}
                          </span>
                          <LessonText lesson={lesson} />
                        </td>
                        <td>
                          {SOURCES[lesson.source]}
                          {lesson.sourceRef && (
                            <span className="cell-note wrap">
                              {lesson.sourceRef}
                            </span>
                          )}
                        </td>
                        <td>
                          <div className="row-actions">
                            <Link
                              href={`${page}&edit=${lesson.id}`}
                              className="button quiet small"
                              aria-label={`Edit lesson ${i + 1}`}
                            >
                              Edit
                            </Link>
                            <MoveButtons
                              action={moveLesson}
                              id={lesson.id}
                              repo={repo}
                              area={area.name}
                              first={i === 0}
                              last={i === active.length - 1}
                              label={`lesson ${i + 1}`}
                            />
                            <RetireButton
                              action={retireLesson}
                              id={lesson.id}
                              repo={repo}
                              area={area.name}
                              retire="retire"
                              label={`lesson ${i + 1}`}
                            />
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          {retired.length > 0 && (
            <section aria-labelledby="retired">
              <h2 id="retired">Retired lessons</h2>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Lesson</th>
                      <th scope="col">Retired</th>
                      <th scope="col">
                        <span className="visually-hidden">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {retired.map((lesson) => (
                      <tr key={lesson.id}>
                        <td>
                          <LessonText lesson={lesson} />
                        </td>
                        <td className="nowrap">{utc(lesson.retiredAt)}</td>
                        <td>
                          <RetireButton
                            action={retireLesson}
                            id={lesson.id}
                            repo={repo}
                            area={area.name}
                            retire="restore"
                            label="this lesson"
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}
    </>
  );
}
