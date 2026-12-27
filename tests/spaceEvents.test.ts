import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  type APISpaceEventRecurrence,
  SpaceEventEntityType,
  SpaceEventFrequency,
  SpaceEventWeekday,
} from "@mutualzz/types";
import {
  createSpaceEventSchema,
  spaceEventRecurrenceSchema,
} from "@mutualzz/validators";
import {
  isValidTimezone,
  nextOccurrence,
  recurrenceMatchesStart,
} from "../src/util/spaceEventRecurrence.ts";

const rule = (
  overrides: Partial<APISpaceEventRecurrence>,
): APISpaceEventRecurrence => ({
  frequency: SpaceEventFrequency.Weekly,
  interval: 1,
  byWeekday: null,
  byNWeekday: null,
  byMonth: null,
  byMonthDay: null,
  timezone: "UTC",
  ...overrides,
});

describe("space event recurrence rules", () => {
  test("accepts Discord's daily weekday sets and rejects others", () => {
    const weekdays = [0, 1, 2, 3, 4];
    assert.ok(
      spaceEventRecurrenceSchema.safeParse({
        frequency: SpaceEventFrequency.Daily,
        byWeekday: weekdays,
        timezone: "UTC",
      }).success,
    );
    assert.ok(
      !spaceEventRecurrenceSchema.safeParse({
        frequency: SpaceEventFrequency.Daily,
        byWeekday: [0, 2],
        timezone: "UTC",
      }).success,
    );
  });

  test("only weekly events can repeat every other week", () => {
    assert.ok(
      spaceEventRecurrenceSchema.safeParse({
        frequency: SpaceEventFrequency.Weekly,
        interval: 2,
        byWeekday: [SpaceEventWeekday.Friday],
        timezone: "UTC",
      }).success,
    );
    assert.ok(
      !spaceEventRecurrenceSchema.safeParse({
        frequency: SpaceEventFrequency.Monthly,
        interval: 2,
        byNWeekday: [{ n: 1, day: SpaceEventWeekday.Friday }],
        timezone: "UTC",
      }).success,
    );
  });

  test("weekly needs one weekday, yearly one date", () => {
    assert.ok(
      !spaceEventRecurrenceSchema.safeParse({
        frequency: SpaceEventFrequency.Weekly,
        byWeekday: [0, 1],
        timezone: "UTC",
      }).success,
    );
    assert.ok(
      !spaceEventRecurrenceSchema.safeParse({
        frequency: SpaceEventFrequency.Yearly,
        byMonth: [12],
        timezone: "UTC",
      }).success,
    );
  });
});

describe("space event shape", () => {
  const startsAt = "2027-01-04T18:00:00.000Z";

  test("external events need a location and an end time", () => {
    assert.ok(
      !createSpaceEventSchema.safeParse({
        name: "Movie night",
        startsAt,
        entityType: SpaceEventEntityType.External,
        location: "Somewhere",
      }).success,
    );
    assert.ok(
      createSpaceEventSchema.safeParse({
        name: "Movie night",
        startsAt,
        endsAt: "2027-01-04T20:00:00.000Z",
        entityType: SpaceEventEntityType.External,
        location: "Somewhere",
      }).success,
    );
  });

  test("voice events need a channel and no location", () => {
    assert.ok(
      !createSpaceEventSchema.safeParse({
        name: "Game night",
        startsAt,
        entityType: SpaceEventEntityType.Voice,
      }).success,
    );
    assert.ok(
      createSpaceEventSchema.safeParse({
        name: "Game night",
        startsAt,
        entityType: SpaceEventEntityType.Voice,
        channelId: "123",
      }).success,
    );
  });

  test("the end has to be after the start", () => {
    assert.ok(
      !createSpaceEventSchema.safeParse({
        name: "Game night",
        startsAt,
        endsAt: startsAt,
        entityType: SpaceEventEntityType.Voice,
        channelId: "123",
      }).success,
    );
  });
});

describe("next occurrence", () => {
  test("weekly keeps the weekday and wall-clock time across DST", () => {
    const weekly = rule({
      byWeekday: [SpaceEventWeekday.Saturday],
      timezone: "America/New_York",
    });
    const start = new Date("2027-03-06T23:00:00.000Z");
    assert.ok(recurrenceMatchesStart(weekly, start));
    const next = nextOccurrence(weekly, start, start);
    assert.equal(next?.toISOString(), "2027-03-13T23:00:00.000Z");
    const afterDst = nextOccurrence(weekly, next!, next!);
    assert.equal(afterDst?.toISOString(), "2027-03-20T22:00:00.000Z");
  });

  test("weekday matching uses the event's time zone", () => {
    const weekly = rule({
      byWeekday: [SpaceEventWeekday.Monday],
      timezone: "America/Los_Angeles",
    });
    assert.ok(
      recurrenceMatchesStart(weekly, new Date("2027-01-05T03:00:00.000Z")),
    );
    assert.ok(
      !recurrenceMatchesStart(
        rule({ byWeekday: [SpaceEventWeekday.Monday] }),
        new Date("2027-01-05T03:00:00.000Z"),
      ),
    );
  });

  test("every other week skips a week", () => {
    const biweekly = rule({
      interval: 2,
      byWeekday: [SpaceEventWeekday.Monday],
    });
    const start = new Date("2027-01-04T18:00:00.000Z");
    assert.equal(
      nextOccurrence(biweekly, start, start)?.toISOString(),
      "2027-01-18T18:00:00.000Z",
    );
  });

  test("daily on weekdays skips the weekend", () => {
    const weekdays = rule({
      frequency: SpaceEventFrequency.Daily,
      byWeekday: [0, 1, 2, 3, 4],
    });
    const friday = new Date("2027-01-08T09:00:00.000Z");
    assert.equal(
      nextOccurrence(weekdays, friday, friday)?.toISOString(),
      "2027-01-11T09:00:00.000Z",
    );
  });

  test("monthly on the nth weekday", () => {
    const secondTuesday = rule({
      frequency: SpaceEventFrequency.Monthly,
      byNWeekday: [{ n: 2, day: SpaceEventWeekday.Tuesday }],
    });
    const start = new Date("2027-01-12T18:00:00.000Z");
    assert.ok(recurrenceMatchesStart(secondTuesday, start));
    assert.equal(
      nextOccurrence(secondTuesday, start, start)?.toISOString(),
      "2027-02-09T18:00:00.000Z",
    );
  });

  test("monthly on the fifth weekday skips months without one", () => {
    const fifthFriday = rule({
      frequency: SpaceEventFrequency.Monthly,
      byNWeekday: [{ n: 5, day: SpaceEventWeekday.Friday }],
    });
    const start = new Date("2027-01-29T18:00:00.000Z");
    assert.ok(recurrenceMatchesStart(fifthFriday, start));
    assert.equal(
      nextOccurrence(fifthFriday, start, start)?.toISOString(),
      "2027-04-30T18:00:00.000Z",
    );
  });

  test("yearly on February 29 waits for a leap year", () => {
    const leapDay = rule({
      frequency: SpaceEventFrequency.Yearly,
      byMonth: [2],
      byMonthDay: [29],
    });
    const start = new Date("2028-02-29T12:00:00.000Z");
    assert.equal(
      nextOccurrence(leapDay, start, start)?.toISOString(),
      "2032-02-29T12:00:00.000Z",
    );
  });

  test("rolls past a late sweep to the first date after now", () => {
    const weekly = rule({ byWeekday: [SpaceEventWeekday.Monday] });
    const start = new Date("2027-01-04T18:00:00.000Z");
    const now = new Date("2027-01-26T00:00:00.000Z");
    assert.equal(
      nextOccurrence(weekly, start, now)?.toISOString(),
      "2027-02-01T18:00:00.000Z",
    );
  });

  test("rejects unknown time zones", () => {
    assert.ok(isValidTimezone("Europe/Berlin"));
    assert.ok(!isValidTimezone("Mars/Olympus"));
  });
});
