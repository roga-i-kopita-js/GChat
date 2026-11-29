let current: (() => void) | undefined;

/** One audible attachment per document, including the local recording preview. */
export function focusAttachment(stop: () => void): () => void {
  if (current !== stop) {
    current?.();
    current = stop;
  }

  return () => {
    if (current === stop) {
      current = undefined;
    }
  };
}

export function pauseAttachments(): void {
  current?.();
  current = undefined;
}
