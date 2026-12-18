/** Shared by Next middleware and server routes. Never fall back to a public signing key. */
export function sessionKey() {
  const value = process.env.SESSION_SECRET;
  return value && value.trim().length >= 32 ? new TextEncoder().encode(value) : null;
}
