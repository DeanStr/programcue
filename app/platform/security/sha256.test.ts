import { describe, expect, it } from "vitest";

import {
  sha256Base64Url,
  sha256Bytes,
  sha256Hex,
} from "~/platform/security/sha256";

const abcHex =
  "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

describe("SHA-256 helpers", () => {
  it("hashes the UTF-8 encoding of strings", async () => {
    await expect(sha256Hex("abc")).resolves.toBe(abcHex);
    await expect(sha256Hex("Café ☕")).resolves.toBe(
      "0c3eecb944c2e450fd5306f55518b2c6bc0bd710732cf11c2baf282f95d594d4",
    );
  });

  it("hashes raw bytes and buffers identically to their string form", async () => {
    const bytes = new TextEncoder().encode("abc");
    await expect(sha256Hex(bytes)).resolves.toBe(abcHex);
    await expect(sha256Hex(bytes.buffer)).resolves.toBe(abcHex);
    const digest = await sha256Bytes("abc");
    expect(digest).toBeInstanceOf(Uint8Array);
    expect(digest.byteLength).toBe(32);
  });

  it("encodes digests as unpadded base64url", async () => {
    await expect(sha256Base64Url("abc")).resolves.toBe(
      "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0",
    );
  });
});
