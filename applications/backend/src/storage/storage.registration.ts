export type StorageRegistration = { kind: 'root' } | { kind: 'feature'; featureKey: string };

// Declaration metadata only. Uniqueness is checked against each application's graph.
export const storageRegistrations = new WeakMap<Function, StorageRegistration>();
