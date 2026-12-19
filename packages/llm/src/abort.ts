export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    if (signal.reason !== undefined) {
      throw signal.reason;
    }
    throw new DOMException("The operation was aborted.", "AbortError");
  }
}

export function abortableDelay(
  milliseconds: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  throwIfAborted(signal);
  if (milliseconds <= 0) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      try {
        throwIfAborted(signal);
        reject(new DOMException("The operation was aborted.", "AbortError"));
      } catch (error) {
        reject(error);
      }
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
