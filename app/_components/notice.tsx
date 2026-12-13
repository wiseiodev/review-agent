// The result of the last action, from the URL that the action redirected to.
export function Notice({
  notice,
  error,
}: {
  notice?: string | string[];
  error?: string | string[];
}) {
  if (typeof error === "string") {
    return (
      <p role="alert" className="notice error">
        {error}
      </p>
    );
  }
  if (typeof notice === "string") {
    return (
      <p role="status" className="notice success">
        {notice}
      </p>
    );
  }
  return null;
}

export type SearchParams = Promise<
  Record<string, string | string[] | undefined>
>;

export const one = (value: string | string[] | undefined) =>
  typeof value === "string" ? value : undefined;
