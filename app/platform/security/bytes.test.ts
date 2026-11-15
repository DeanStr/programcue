import { describe, expect, it } from "vitest";

import {
  bytesToBase64,
  bytesToBase64Url,
  bytesToHex,
  constantTimeEqual,
} from "~/platform/security/bytes";

const sample = Uint8Array.from([
  0, 1, 15, 16, 127, 128, 250, 251, 252, 253, 254, 255,
]);

describe("byte encoders", () => {
  it("encodes lowercase two-digit hexadecimal from bytes or buffers", () => {
    expect(bytesToHex(sample)).toBe("00010f107f80fafbfcfdfeff");
    expect(bytesToHex(sample.buffer)).toBe("00010f107f80fafbfcfdfeff");
    expect(bytesToHex(new Uint8Array())).toBe("");
  });

  it("encodes padded standard base64", () => {
    expect(bytesToBase64(sample)).toBe("AAEPEH+A+vv8/f7/");
    expect(bytesToBase64(Uint8Array.from([251, 255]))).toBe("+/8=");
  });

  it("encodes unpadded URL-safe base64", () => {
    expect(bytesToBase64Url(sample)).toBe("AAEPEH-A-vv8_f7_");
    expect(bytesToBase64Url(Uint8Array.from([251, 255]))).toBe("-_8");
  });

  it("encodes inputs larger than one conversion chunk", async () => {
    const bytes = Uint8Array.from({ length: 100_000 }, (_, index) => index);
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(bytesToBase64(bytes)),
    );
    expect(bytesToHex(digest)).toBe(
      "645a9d34b964125a95a89d70c237d47e1ac606e09cae3ca45e6b000f79a859d0",
    );
  });
});

describe("constantTimeEqual", () => {
  it("compares byte sequences exactly", () => {
    expect(constantTimeEqual(sample, sample.slice())).toBe(true);
    expect(constantTimeEqual(sample, sample.slice(0, -1))).toBe(false);
    const changed = sample.slice();
    changed[changed.length - 1] = 0;
    expect(constantTimeEqual(sample, changed)).toBe(false);
  });
});
