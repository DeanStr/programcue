export function serverOwnedSearch(
  search: string,
  clientOwnedParameters: readonly string[],
) {
  const params = new URLSearchParams(search);
  for (const parameter of clientOwnedParameters) params.delete(parameter);
  params.sort();
  return params.toString();
}

export function onlyClientSearchParametersChanged(
  currentUrl: URL,
  nextUrl: URL,
  clientOwnedParameters: readonly string[],
) {
  if (
    currentUrl.pathname !== nextUrl.pathname ||
    currentUrl.search === nextUrl.search
  ) {
    return false;
  }

  return (
    serverOwnedSearch(currentUrl.search, clientOwnedParameters) ===
    serverOwnedSearch(nextUrl.search, clientOwnedParameters)
  );
}

export const PUBLIC_PROGRAMME_CLIENT_SEARCH_PARAMETERS = [
  "query",
  "speakerQuery",
  "galleryQuery",
  "day",
  "track",
  "format",
  "room",
] as const;

export const SCHEDULE_SOURCE_CLIENT_SEARCH_PARAMETERS = [
  "sourceQuery",
] as const;
