// Internal Fate mutations are called by typed renderer code. The native bridge
// remains responsible for validating commands crossing process boundaries.
export const input = <T>() => ({ parse: (value: T) => value });
