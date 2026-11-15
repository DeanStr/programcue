import { bytesToBase64Url } from "~/platform/security/bytes";

export const SCHEDULE_REVIEW_TOKEN_BYTE_LENGTH = 32;
export const SCHEDULE_REVIEW_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

export function createScheduleReviewToken() {
  return bytesToBase64Url(
    crypto.getRandomValues(new Uint8Array(SCHEDULE_REVIEW_TOKEN_BYTE_LENGTH)),
  );
}

export function isScheduleReviewToken(value: string) {
  return SCHEDULE_REVIEW_TOKEN_PATTERN.test(value);
}
