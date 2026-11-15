import { describe, expect, it } from "vitest";

import { parseJson, parsePersistedJson } from "~/lib/json";

describe("parseJson", () => {
  it("parses JSON text", () => {
    expect(parseJson('{"a":[1,null]}', "Record 1")).toEqual({ a: [1, null] });
  });

  it("names the corrupt record and keeps the parser error as the cause", () => {
    let thrown: unknown;
    try {
      parseJson("{", "Record 1");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("Record 1 contains invalid JSON.");
    expect((thrown as Error).cause).toBeInstanceOf(SyntaxError);
  });
});

describe("parsePersistedJson", () => {
  it("parses strings and passes non-string column values through", () => {
    expect(parsePersistedJson("[1,2]", "Column")).toEqual([1, 2]);
    expect(parsePersistedJson(null, "Column")).toBeNull();
    const decoded = { a: 1 };
    expect(parsePersistedJson(decoded, "Column")).toBe(decoded);
  });

  it("rejects corrupt persisted JSON with the column label", () => {
    expect(() => parsePersistedJson("{", "Session tags")).toThrowError(
      new Error("Session tags contains invalid persisted JSON."),
    );
  });
});
