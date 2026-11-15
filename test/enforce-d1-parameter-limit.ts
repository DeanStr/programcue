import { env } from "cloudflare:test";

// Cloudflare D1 rejects statements with more than 100 bound parameters, but
// local workerd SQLite accepts far more. Enforce the production limit on every
// prepared statement in Worker tests so oversized placeholder lists fail here.
// Bind list-shaped inputs as one JSON array: `IN (SELECT value FROM json_each(?))`.
const D1_MAX_BOUND_PARAMETERS = 100;

const statementPrototype = Object.getPrototypeOf(
  env.DB.prepare("SELECT 1"),
) as D1PreparedStatement;
const bind = statementPrototype.bind;

statementPrototype.bind = function bindWithD1ParameterLimit(
  this: D1PreparedStatement,
  ...values: unknown[]
) {
  if (values.length > D1_MAX_BOUND_PARAMETERS) {
    throw new Error(
      `D1 statement bound ${values.length} parameters; Cloudflare D1 allows at most ${D1_MAX_BOUND_PARAMETERS}.`,
    );
  }
  return bind.apply(this, values);
};
