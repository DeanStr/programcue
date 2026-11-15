import { bytesToBase64Url, bytesToHex } from "./bytes";

const encoder = new TextEncoder();

/** SHA-256 of a UTF-8 string or of raw bytes. */
export async function sha256Bytes(
  value: string | ArrayBuffer | Uint8Array<ArrayBuffer>,
) {
  return new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      typeof value === "string" ? encoder.encode(value) : value,
    ),
  );
}

/** Lowercase hexadecimal SHA-256 digest. */
export async function sha256Hex(
  value: string | ArrayBuffer | Uint8Array<ArrayBuffer>,
) {
  return bytesToHex(await sha256Bytes(value));
}

/** Unpadded base64url SHA-256 digest. */
export async function sha256Base64Url(value: string) {
  return bytesToBase64Url(await sha256Bytes(value));
}
