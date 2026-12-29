import {
  type APIMentionableValues,
  type APIMenuSettings,
  type APIMenuValues,
  ComponentType,
  HttpException,
  HttpStatusCode,
} from "@mutualzz/types";
import {
  type CommandPlace,
  findVisibleChannel,
  isSpaceMember,
  isSpaceRole,
} from "./commandOptions";

export const checkValueCount = (
  { minValues, maxValues }: { minValues: number; maxValues: number },
  count: number,
) => {
  if (count < minValues || count > maxValues)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      minValues === maxValues
        ? `Pick exactly ${minValues}`
        : `Pick between ${minValues} and ${maxValues}`,
    );
};

const isAllowedChannel = async (
  menu: Extract<APIMenuSettings, { type: ComponentType.ChannelMenu }>,
  value: string,
  place: CommandPlace,
) => {
  const channel = await findVisibleChannel(place, value);
  return (
    channel !== null &&
    (!menu.channelTypes || menu.channelTypes.includes(channel.type))
  );
};

const isAllowedValue = (
  menu: APIMenuSettings,
  value: string,
  place: CommandPlace,
) => {
  switch (menu.type) {
    case ComponentType.StringMenu:
      return menu.options.some((option) => option.value === value);
    case ComponentType.UserMenu:
    case ComponentType.MentionableMenu:
      return isSpaceMember(place.spaceId, value);
    case ComponentType.RoleMenu:
      return isSpaceRole(place.spaceId, value);
    case ComponentType.ChannelMenu:
      return isAllowedChannel(menu, value, place);
  }
};

const requireAllowed = (allowed: boolean[]) => {
  if (allowed.includes(false))
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "One of the picked values isn't available",
    );
};

export const checkMenuValues = async (
  menu: APIMenuSettings,
  values: string[],
  place: CommandPlace,
): Promise<APIMenuValues | APIMentionableValues> => {
  checkValueCount(menu, values.length);

  if (menu.type !== ComponentType.MentionableMenu) {
    requireAllowed(
      await Promise.all(
        values.map((value) => isAllowedValue(menu, value, place)),
      ),
    );
    return { type: menu.type, values };
  }

  const areRoles = await Promise.all(
    values.map((value) => isSpaceRole(place.spaceId, value)),
  );
  const roleIds = values.filter((_value, index) => areRoles[index]);
  const userIds = values.filter((_value, index) => !areRoles[index]);
  requireAllowed(
    await Promise.all(
      userIds.map((userId) => isAllowedValue(menu, userId, place)),
    ),
  );

  return { type: menu.type, values, userIds, roleIds };
};
