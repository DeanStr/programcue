/**
 * The arguments of a context-first function after its context, for a service
 * method that delegates to it: `(...args: ContextArguments<typeof fn>) =>
 * fn(context, ...args)`. Generic functions lose their type parameters through
 * this type; write those delegations out explicitly.
 */
export type ContextArguments<F> = F extends (
  context: never,
  ...args: infer Arguments
) => unknown
  ? Arguments
  : never;
