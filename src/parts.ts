const minimumPartSize = 6 * 1024 ** 2;
const maximumPartSize = 5 * 1024 ** 3;
const maximumParts = 10_000;
export const concurrency = 5;

export function partSizeFor(size: number) {
  if (!Number.isSafeInteger(size) || size < 0 || size > maximumParts * maximumPartSize) {
    throw new RangeError('File size exceeds the supported multipart range');
  }
  return Math.max(minimumPartSize, Math.ceil(size / maximumParts));
}

// Waiting uploads hold no Blob slices. Slots transfer to waiters in arrival order.
export class PartPool {
  #free = concurrency;
  #waiting = new Set<() => void>();

  async run<T>(signal: AbortSignal, upload: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.#free > 0) this.#free--;
    else {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal.removeEventListener('abort', cancel);
          resolve();
        };
        const cancel = () => {
          this.#waiting.delete(wake);
          reject(signal.reason);
        };
        signal.addEventListener('abort', cancel, { once: true });
        this.#waiting.add(wake);
      });
    }

    try {
      signal.throwIfAborted();
      return await upload();
    } finally {
      const next = this.#waiting.values().next();
      if (next.done) this.#free++;
      else {
        this.#waiting.delete(next.value);
        next.value();
      }
    }
  }
}
