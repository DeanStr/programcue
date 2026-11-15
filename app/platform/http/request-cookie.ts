/**
 * Returns the first decodable value of the named request cookie, or null.
 * Malformed percent-encoding is skipped rather than thrown.
 */
export function cookieValue(request: Request, name: string) {
  for (const item of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = item.trim().split("=");
    if (key !== name) continue;
    try {
      return decodeURIComponent(value.join("="));
    } catch {}
  }
  return null;
}
