export const WRITE_LEASE_MS = 10 * 60_000;

export function writeLeaseActive(start: Date | string | null | undefined, now = Date.now()) {
  const time = start ? new Date(start).getTime() : NaN;
  return Number.isFinite(time) && now - time < WRITE_LEASE_MS;
}
