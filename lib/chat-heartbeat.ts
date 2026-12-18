// Emit both event types on the same tick so a slow provider cannot starve the UI.
export function startChatHeartbeat(ping: () => void, progress: () => void, checkStop: () => void) {
  const timer = setInterval(() => {
    ping();
    progress();
    checkStop();
  }, 10_000);
  return () => clearInterval(timer);
}
