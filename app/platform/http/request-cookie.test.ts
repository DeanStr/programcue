import { describe, expect, it } from "vitest";

import { cookieValue } from "~/platform/http/request-cookie";

function request(cookie?: string) {
  return new Request("https://programcue.test/", {
    headers: cookie === undefined ? {} : { cookie },
  });
}

describe("cookieValue", () => {
  it("decodes the named cookie and keeps embedded equals signs", () => {
    expect(
      cookieValue(request("other=1; session=a%20b=c==; last=2"), "session"),
    ).toBe("a b=c==");
  });

  it("returns null when the header or cookie is absent", () => {
    expect(cookieValue(request(), "session")).toBeNull();
    expect(cookieValue(request("sessions=1; xsession=2"), "session")).toBe(
      null,
    );
  });

  it("skips undecodable duplicates and uses the next decodable value", () => {
    expect(
      cookieValue(request("session=%E0%A4%A; session=ok"), "session"),
    ).toBe("ok");
    expect(cookieValue(request("session=%E0%A4%A"), "session")).toBeNull();
  });
});
