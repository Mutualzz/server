import {
  type APISpaceEventRecurrence,
  SpaceEventFrequency,
  type SpaceEventWeekday,
} from "@mutualzz/types";
import dayjs, { type Dayjs } from "dayjs";
import timezone from "dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";

dayjs.extend(utc);
dayjs.extend(timezone);

const MAX_STEPS = 5_000;

export const isValidTimezone = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

const weekdayOf = (calendarDay: Dayjs) =>
  ((calendarDay.day() + 6) % 7) as SpaceEventWeekday;

const localParts = (instant: Date, zone: string) => {
  const local = dayjs(instant).tz(zone);
  return {
    calendarDay: dayjs.utc(local.format("YYYY-MM-DD")),
    time: local.format("HH:mm:ss"),
  };
};

const toInstant = (calendarDay: Dayjs, time: string, zone: string) =>
  dayjs.tz(`${calendarDay.format("YYYY-MM-DD")} ${time}`, zone).toDate();

const nthWeekdayOfMonth = (
  monthStart: Dayjs,
  weekday: SpaceEventWeekday,
  n: number,
) => {
  const offset = (weekday - weekdayOf(monthStart) + 7) % 7;
  const candidate = monthStart.add(offset + (n - 1) * 7, "day");
  return candidate.month() === monthStart.month() ? candidate : null;
};

const matchesCalendarDay = (
  rule: APISpaceEventRecurrence,
  calendarDay: Dayjs,
) => {
  const weekday = weekdayOf(calendarDay);
  switch (rule.frequency) {
    case SpaceEventFrequency.Daily:
      return !rule.byWeekday?.length || rule.byWeekday.includes(weekday);
    case SpaceEventFrequency.Weekly:
      return rule.byWeekday?.[0] === weekday;
    case SpaceEventFrequency.Monthly: {
      const target = rule.byNWeekday?.[0];
      return (
        !!target &&
        target.day === weekday &&
        Math.ceil(calendarDay.date() / 7) === target.n
      );
    }
    case SpaceEventFrequency.Yearly:
      return (
        rule.byMonth?.[0] === calendarDay.month() + 1 &&
        rule.byMonthDay?.[0] === calendarDay.date()
      );
  }
};

export const recurrenceMatchesStart = (
  rule: APISpaceEventRecurrence,
  startsAt: Date,
) => matchesCalendarDay(rule, localParts(startsAt, rule.timezone).calendarDay);

const candidateDay = (
  rule: APISpaceEventRecurrence,
  firstDay: Dayjs,
  step: number,
) => {
  switch (rule.frequency) {
    case SpaceEventFrequency.Daily: {
      const day = firstDay.add(step, "day");
      return matchesCalendarDay(rule, day) ? day : null;
    }
    case SpaceEventFrequency.Weekly:
      return firstDay.add(step * 7 * rule.interval, "day");
    case SpaceEventFrequency.Monthly: {
      const target = rule.byNWeekday?.[0];
      if (!target) return null;
      return nthWeekdayOfMonth(
        firstDay.startOf("month").add(step, "month"),
        target.day,
        target.n,
      );
    }
    case SpaceEventFrequency.Yearly: {
      const month = rule.byMonth?.[0];
      const monthDay = rule.byMonthDay?.[0];
      if (!month || !monthDay) return null;
      const year = firstDay.year() + step;
      const day = dayjs.utc(
        `${year}-${String(month).padStart(2, "0")}-${String(monthDay).padStart(2, "0")}`,
      );
      return day.isValid() && day.date() === monthDay && day.year() === year
        ? day
        : null;
    }
  }
};

export const nextOccurrence = (
  rule: APISpaceEventRecurrence,
  startsAt: Date,
  after: Date,
) => {
  const { calendarDay, time } = localParts(startsAt, rule.timezone);
  const floor = Math.max(after.getTime(), startsAt.getTime());

  for (let step = 1; step <= MAX_STEPS; step++) {
    const day = candidateDay(rule, calendarDay, step);
    if (!day) continue;
    const instant = toInstant(day, time, rule.timezone);
    if (instant.getTime() > floor) return instant;
  }

  return null;
};
