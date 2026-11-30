/** Serialize Lasso's temporary clipboard transactions and ordinary writes. */
let pending: Promise<unknown> = Promise.resolve();

export function withClipboardAccess<T>(action: () => Promise<T> | T): Promise<T> {
  const result = pending.then(action, action);
  pending = result.catch(() => {});
  return result;
}
