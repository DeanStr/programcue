import { expect, it } from "vitest";
import { renderWithStyleNonce } from "~/components/ui/scoped-style.test-support";
import { EventScheduleConfigurationPanels } from "./event-schedule-configuration-panel";

it("keeps tracks with invalid stored colours editable without emitting the value as CSS", () => {
  const html = renderWithStyleNonce(
    <EventScheduleConfigurationPanels
      tracks={[
        {
          id: "track-keynote",
          slug: "keynote",
          name: "Keynote",
          colourToken: "blue",
          position: 0,
          exclusive: false,
          isPublic: true,
        },
      ]}
      setTracks={() => {}}
      sessionFormats={[]}
      setSessionFormats={() => {}}
      onRemove={() => {}}
      focusedTrackId={null}
      onDraftStateChange={() => {}}
    />,
  );
  expect(html).toContain("Clear invalid colour for Keynote");
  expect(html).not.toContain("background:blue");
});
