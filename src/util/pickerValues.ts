import {
  type APIComponentEmoji,
  type APIDatePickerSettings,
  HttpException,
  HttpStatusCode,
} from "@mutualzz/types";
import {
  isDateInRange,
  isSnowflake,
  parsePickedDate,
} from "@mutualzz/validators";
import { resolveComponentEmoji } from "./messages/componentEmojis";

export const checkPickedDate = (
  picker: APIDatePickerSettings,
  value: string,
) => {
  const picked = parsePickedDate(picker.style, value);
  if (!picked)
    throw new HttpException(HttpStatusCode.BadRequest, "Pick a valid date");
  if (!isDateInRange(picker, picked))
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "The picked date is outside the allowed range",
    );

  return picked;
};

export const checkPickedEmoji = (
  value: string,
  place: { channelId: string; userId: string },
): Promise<APIComponentEmoji> =>
  resolveComponentEmoji(
    isSnowflake(value) ? { id: value, name: "" } : { name: value },
    place,
  );
