/** Read a dot and bracket path ("body.items[0].id") from a value. An empty path is the value itself. Inherited properties are not found. */
export function lookup(value: unknown, path: string): { found: boolean; value?: unknown } {
  let cur = value;
  for (const key of path.match(/[^.[\]]+/g) ?? []) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, key)) return { found: false };
    cur = (cur as Record<string, unknown>)[key];
  }
  return { found: true, value: cur };
}
