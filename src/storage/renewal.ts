export function renewEvery(
  intervalMs: number,
  renew: () => Promise<void>,
  onLost: (error: unknown) => void,
) {
  let renewal: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (renewal) return;
    renewal = renew()
      .catch(onLost)
      .finally(() => {
        renewal = undefined;
      });
  }, intervalMs);
  return async () => {
    clearInterval(timer);
    await renewal;
  };
}
