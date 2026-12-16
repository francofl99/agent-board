import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractVideoCallLink,
  filterAcceptedMeetEvent,
  parseGoogleCredentialsJson,
  type GoogleCalendarEvent,
} from "./calendar.js";

function baseEvent(overrides: Partial<GoogleCalendarEvent> = {}): GoogleCalendarEvent {
  return {
    id: "evt_1",
    status: "confirmed",
    eventType: "default",
    summary: "Daily Standup",
    start: { dateTime: "2026-12-15T10:00:00-03:00" },
    end: { dateTime: "2026-12-15T10:30:00-03:00" },
    hangoutLink: "https://meet.google.com/abc-defg-hij",
    organizer: { email: "lead@company.com", self: false },
    attendees: [
      { email: "lead@company.com", organizer: true, responseStatus: "accepted" },
      { email: "me@company.com", self: true, responseStatus: "accepted" },
    ],
    ...overrides,
  };
}

test("includes accepted Google Meet event with exact event duration", () => {
  const res = filterAcceptedMeetEvent(baseEvent({ recurringEventId: "series_daily" }));
  assert.ok(res);
  assert.equal(res.id, "evt_1");
  assert.equal(res.recurringEventId, "series_daily");
  assert.equal(res.title, "Daily Standup");
  assert.equal(res.endMs - res.startMs, 30 * 60_000);
  assert.equal(res.meetUrl, "https://meet.google.com/abc-defg-hij");
});

test("excludes declined, tentative, and needsAction meetings", () => {
  for (const status of ["declined", "tentative", "needsAction"]) {
    const ev = baseEvent({
      attendees: [
        { email: "lead@company.com", organizer: true, responseStatus: "accepted" },
        { email: "me@company.com", self: true, responseStatus: status },
      ],
    });
    assert.equal(filterAcceptedMeetEvent(ev), null, `expected ${status} to be excluded`);
  }
});

test("excludes accepted events without any video call link", () => {
  const ev = baseEvent({
    hangoutLink: undefined,
    conferenceData: undefined,
    location: "Sala de reuniones piso 3",
    description: "Reunión presencial",
  });
  assert.equal(filterAcceptedMeetEvent(ev), null);
});

test("accepts Zoom and Teams video links in location or description", () => {
  const zoomEv = baseEvent({
    hangoutLink: undefined,
    location: "https://company.zoom.us/j/1234567890?pwd=xyz",
  });
  const zoomRes = filterAcceptedMeetEvent(zoomEv);
  assert.ok(zoomRes);
  assert.match(zoomRes.meetUrl, /zoom\.us\/j\/1234567890/);

  const teamsEv = baseEvent({
    hangoutLink: undefined,
    description: "Join here: https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc",
  });
  const teamsRes = filterAcceptedMeetEvent(teamsEv);
  assert.ok(teamsRes);
  assert.match(teamsRes.meetUrl, /teams\.microsoft\.com\/l\/meetup-join/);

  const confEv = baseEvent({
    hangoutLink: undefined,
    conferenceData: {
      entryPoints: [
        { entryPointType: "phone", uri: "tel:+541112345678" },
        { entryPointType: "video", uri: "https://meet.google.com/xyz-abcd-efg" },
      ],
    },
  });
  assert.equal(extractVideoCallLink(confEv), "https://meet.google.com/xyz-abcd-efg");
});

test("excludes solo self-created reminders/blocks even when Workspace auto-adds a Meet link", () => {
  const soloNoAttendees = baseEvent({
    summary: "Recordatorio: pagar impuestos",
    organizer: { email: "me@company.com", self: true },
    attendees: undefined,
  });
  assert.equal(filterAcceptedMeetEvent(soloNoAttendees), null);

  const soloSelfOnly = baseEvent({
    summary: "Focus block",
    organizer: { email: "me@company.com", self: true },
    attendees: [{ email: "me@company.com", self: true, responseStatus: "accepted" }],
  });
  assert.equal(filterAcceptedMeetEvent(soloSelfOnly), null);
});

test("includes self-organized meeting with external guests", () => {
  const ev = baseEvent({
    organizer: { email: "me@company.com", self: true },
    attendees: [
      { email: "me@company.com", self: true, organizer: true, responseStatus: "accepted" },
      { email: "colleague@company.com", responseStatus: "needsAction" },
    ],
  });
  assert.ok(filterAcceptedMeetEvent(ev));
});

test("includes all-hands meeting where guest list is hidden (attendeesOmitted)", () => {
  const ev = baseEvent({
    attendeesOmitted: true,
    attendees: [{ email: "me@company.com", self: true, responseStatus: "accepted" }],
  });
  assert.ok(filterAcceptedMeetEvent(ev));
});

test("excludes non-default event types, all-day events, and cancelled events", () => {
  for (const eventType of ["outOfOffice", "focusTime", "workingLocation", "fromGmail", "birthday"]) {
    assert.equal(filterAcceptedMeetEvent(baseEvent({ eventType })), null);
  }
  assert.equal(
    filterAcceptedMeetEvent(
      baseEvent({
        start: { date: "2026-12-15" },
        end: { date: "2026-12-16" },
      })
    ),
    null
  );
  assert.equal(filterAcceptedMeetEvent(baseEvent({ status: "cancelled" })), null);
});

test("parses Google OAuth credentials.json for both Desktop (installed) and Web clients", () => {
  const desktop = parseGoogleCredentialsJson(
    JSON.stringify({ installed: { client_id: "id-desktop.apps.googleusercontent.com", client_secret: "sec-1" } })
  );
  assert.deepEqual(desktop, {
    clientId: "id-desktop.apps.googleusercontent.com",
    clientSecret: "sec-1",
  });

  const web = parseGoogleCredentialsJson(
    JSON.stringify({ web: { client_id: "id-web.apps.googleusercontent.com", client_secret: "sec-2" } })
  );
  assert.deepEqual(web, {
    clientId: "id-web.apps.googleusercontent.com",
    clientSecret: "sec-2",
  });

  assert.equal(parseGoogleCredentialsJson("not json"), null);
  assert.equal(parseGoogleCredentialsJson("{}"), null);
});
