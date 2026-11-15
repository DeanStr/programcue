import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("Worker test D1 parameter limit", () => {
  it("rejects statements with more than Cloudflare D1's 100 bound parameters", async () => {
    const values = Array.from({ length: 101 }, (_, index) => index);
    expect(() =>
      env.DB.prepare(
        `SELECT 1 WHERE 1 IN (${values.map(() => "?").join(",")})`,
      ).bind(...values),
    ).toThrow(/bound 101 parameters; Cloudflare D1 allows at most 100/);

    const json = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM json_each(?)",
    )
      .bind(JSON.stringify(values))
      .first<{ count: number }>();
    expect(json?.count).toBe(101);
  });
});
