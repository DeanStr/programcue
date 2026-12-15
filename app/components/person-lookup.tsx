import { Search } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useRouteLoaderData } from "react-router";
import { requireValue } from "~/lib/required-value";
import type { OrganisationPersonMatch as PersonMatch } from "~/modules/people/person-duplicate-service.server";
import type { loader as adminLayoutLoader } from "~/routes/admin-layout";

type SearchResult = {
  query: string;
  matches: PersonMatch[];
  error?: string;
  needsEventSelection?: boolean;
};

export type PersonLookupPurpose = "event-roster" | "submission-speaker";

const activeEventSpeakerStatuses = new Set([
  "prospect",
  "invited",
  "confirmed",
]);

export function personLookupMatchIsDisabled(
  person: PersonMatch,
  purpose: PersonLookupPurpose,
) {
  return (
    purpose === "event-roster" &&
    person.currentEventSpeakerStatus !== null &&
    activeEventSpeakerStatuses.has(person.currentEventSpeakerStatus)
  );
}

export function PersonLookup({
  onSelect,
  label = "Find an existing person",
  suggestedQuery,
  purpose,
}: {
  onSelect(person: PersonMatch): void;
  label?: string;
  suggestedQuery?: string;
  purpose: PersonLookupPurpose;
}) {
  const generatedId = useId();
  const inputId = `person-lookup-${generatedId}`;
  const resultsId = `${inputId}-results`;
  const errorId = `${inputId}-error`;
  const [query, setQuery] = useState("");
  // The admin loader returns a fresh event object after roster writes and
  // event changes. Results belong to that specific snapshot.
  const event = requireValue(
    useRouteLoaderData<typeof adminLayoutLoader>("routes/admin-layout")?.event,
    "Person search requires a current admin event.",
  );
  const [result, setResult] = useState<
    (SearchResult & { event: typeof event }) | null
  >(null);
  const trimmedQuery = query.trim();

  useEffect(() => {
    if (suggestedQuery !== undefined) setQuery(suggestedQuery.trim());
  }, [suggestedQuery]);

  useEffect(() => {
    setResult(null);
    if (trimmedQuery.length < 2) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      // This is a read. A router mutation can cancel a concurrent roster refresh.
      // Keep participant details in a POST body and cancel superseded reads.
      try {
        const response = await fetch("/admin/people/search", {
          method: "POST",
          body: new URLSearchParams({ query: trimmedQuery, eventId: event.id }),
          signal: controller.signal,
          redirect: "error",
        });
        if (response.status === 401) {
          if (!controller.signal.aborted)
            setResult({
              event,
              query: trimmedQuery,
              matches: [],
              error:
                "Your session has expired. Reload the page and sign in again to search for people.",
            });
          return;
        }
        if (response.status === 409 || response.status === 428) {
          if (!controller.signal.aborted)
            setResult({
              event,
              query: trimmedQuery,
              matches: [],
              error:
                response.status === 428
                  ? "Select your current event to search for people."
                  : "The current event changed. Reload the page.",
              needsEventSelection: response.status === 428,
            });
          return;
        }
        if (!response.ok && response.status !== 400 && response.status !== 422)
          throw new Error("Person search failed.");
        const data: SearchResult = await response.json();
        if (
          data.query !== trimmedQuery ||
          !Array.isArray(data.matches) ||
          (!response.ok && !data.error)
        )
          throw new Error("Unexpected person search response.");
        if (!controller.signal.aborted) setResult({ ...data, event });
      } catch {
        if (!controller.signal.aborted)
          setResult({
            event,
            query: trimmedQuery,
            matches: [],
            error: "Could not search existing people. Try again.",
          });
      }
    }, 300);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [event, trimmedQuery]);

  const current =
    result?.event === event && result.query === trimmedQuery ? result : null;
  const searchError = current?.error;
  const matches = current?.matches ?? [];
  return (
    <div className="pc-person-lookup">
      <label className="label" htmlFor={inputId}>
        {label} <span className="subtle">Optional</span>
      </label>
      <div className="pc-input-with-icon">
        <Search aria-hidden size={16} />
        <input
          className="field"
          id={inputId}
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          placeholder="Search name or email before creating a record"
          autoComplete="off"
          maxLength={254}
          aria-controls={resultsId}
          aria-invalid={searchError ? true : undefined}
          aria-describedby={searchError ? errorId : undefined}
        />
      </div>
      <div className="stack-list" id={resultsId} aria-live="polite">
        {!current && trimmedQuery.length >= 2 ? (
          <span className="help">Searching existing people…</span>
        ) : null}
        {searchError ? (
          <span className="field-error" id={errorId} role="alert">
            {searchError}
            {current.needsEventSelection ? (
              <>
                {" "}
                <a href="/events/select">Choose an event</a>
              </>
            ) : null}
          </span>
        ) : null}
        {matches.map((person) => {
          const activeEventSpeaker =
            person.currentEventSpeakerStatus !== null &&
            activeEventSpeakerStatuses.has(person.currentEventSpeakerStatus);
          const restorableEventSpeaker =
            person.currentEventSpeakerStatus === "declined" ||
            person.currentEventSpeakerStatus === "withdrawn";
          return (
            <button
              className="list-row pc-person-lookup-result"
              type="button"
              key={person.personId}
              disabled={personLookupMatchIsDisabled(person, purpose)}
              onClick={() => {
                onSelect(person);
                setQuery("");
              }}
            >
              <span>
                <strong>{person.name}</strong>
                <small className="subtle">{person.email}</small>
              </span>
              <span
                className={`status ${activeEventSpeaker ? "success" : "info"}`}
              >
                {activeEventSpeaker
                  ? "Already on this event roster"
                  : restorableEventSpeaker
                    ? "Previously on this event roster"
                    : "In this organisation"}
              </span>
            </button>
          );
        })}
        {current && !searchError && !matches.length ? (
          <span className="help">
            No existing person matches. Enter a new record below.
          </span>
        ) : null}
      </div>
    </div>
  );
}
