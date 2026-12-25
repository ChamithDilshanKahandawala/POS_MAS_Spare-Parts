// A rupee amount from the URL (e.g. "19.99") as whole cents for the API,
// which only accepts integers: 19.99 * 100 is 1998.9999999999998 in
// JavaScript, so round. Anything that isn't a number becomes undefined
// (the filter is left out instead of the request failing).
export function rupeesToCents(value) {
  if (value === '' || value === null || value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : undefined;
}
