import {
  channelsTable,
  db,
  expressionsTable,
  rolesTable,
  spaceMemberChannelFollowsTable,
  spaceMemberOnboardingResponsesTable,
  spaceMemberRolesTable,
  spaceMembersTable,
  spaceOnboardingOptionsTable,
  spaceOnboardingPromptsTable,
  spaceOnboardingTable,
} from "@mutualzz/database";
import { memberFlags, permissionFlags } from "@mutualzz/bitfield";
import {
  type APIOnboardingPrompt,
  type APIRole,
  type APISpace,
  type APISpaceOnboarding,
  ChannelType,
  ExpressionType,
  HttpException,
  HttpStatusCode,
  isThreadChannelType,
  ONBOARDING_FORBIDDEN_PERMISSIONS,
  ONBOARDING_MIN_DEFAULT_CHANNELS,
  ONBOARDING_MIN_SENDABLE_CHANNELS,
  onboardingChannelIds,
  type OnboardingPromptType,
  type SpaceOnboardingMode,
} from "@mutualzz/types";
import type { PutSpaceOnboarding } from "@mutualzz/validators";
import { and, asc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { filterVisibleChannelsForUser } from "./permissions/util";
import { Snowflake } from "./Snowflake";

const FORBIDDEN_ROLE_BITS = ONBOARDING_FORBIDDEN_PERMISSIONS.reduce<bigint>(
  (bits, flag) => bits | permissionFlags[flag],
  0n,
);

const ONBOARDING_STARTED = memberFlags.OnboardingStarted;
const ONBOARDING_COMPLETED = memberFlags.OnboardingCompleted;
const HIDE_UNFOLLOWED = memberFlags.HideUnfollowedChannels;
const EVERYONE_PROBE_USER_ID = 0n;

export const isRoleSafeForOnboarding = (role: Pick<APIRole, "allow">) =>
  (BigInt(role.allow ?? 0) & FORBIDDEN_ROLE_BITS) === 0n;

export const hasOnboardingFlag = (
  flags: bigint | string | number | null | undefined,
  flag: "started" | "completed",
) => {
  const bit = flag === "started" ? ONBOARDING_STARTED : ONBOARDING_COMPLETED;
  return (BigInt(flags ?? 0) & bit) === bit;
};

export async function isOnboardingEnabled(spaceId: string) {
  const row = await db.query.spaceOnboardingTable.findFirst({
    columns: { enabled: true },
    where: eq(spaceOnboardingTable.spaceId, BigInt(spaceId)),
  });
  return row?.enabled ?? false;
}

export async function getSpaceOnboarding(
  spaceId: string,
  userId?: string,
): Promise<APISpaceOnboarding> {
  const [settings, prompts, options, responses, channels, roles] =
    await Promise.all([
      db.query.spaceOnboardingTable.findFirst({
        where: eq(spaceOnboardingTable.spaceId, BigInt(spaceId)),
      }),
      db
        .select()
        .from(spaceOnboardingPromptsTable)
        .where(eq(spaceOnboardingPromptsTable.spaceId, BigInt(spaceId)))
        .orderBy(asc(spaceOnboardingPromptsTable.position)),
      db
        .select()
        .from(spaceOnboardingOptionsTable)
        .where(eq(spaceOnboardingOptionsTable.spaceId, BigInt(spaceId)))
        .orderBy(asc(spaceOnboardingOptionsTable.position)),
      userId
        ? db
            .select({ optionId: spaceMemberOnboardingResponsesTable.optionId })
            .from(spaceMemberOnboardingResponsesTable)
            .where(
              and(
                eq(
                  spaceMemberOnboardingResponsesTable.spaceId,
                  BigInt(spaceId),
                ),
                eq(spaceMemberOnboardingResponsesTable.userId, BigInt(userId)),
              ),
            )
        : Promise.resolve([]),
      db
        .select({ id: channelsTable.id })
        .from(channelsTable)
        .where(eq(channelsTable.spaceId, BigInt(spaceId))),
      db
        .select({ id: rolesTable.id })
        .from(rolesTable)
        .where(eq(rolesTable.spaceId, BigInt(spaceId))),
    ]);

  const channelIds = new Set(channels.map((channel) => channel.id.toString()));
  const roleIds = new Set(roles.map((role) => role.id.toString()));
  const liveChannels = (ids: bigint[]) =>
    ids.map(String).filter((channelId) => channelIds.has(channelId));

  const promptList: APIOnboardingPrompt[] = prompts.map((prompt) => ({
    id: prompt.id.toString(),
    type: prompt.type as OnboardingPromptType,
    title: prompt.title,
    singleSelect: prompt.singleSelect,
    required: prompt.required,
    inOnboarding: prompt.inOnboarding,
    options: options
      .filter((option) => option.promptId === prompt.id)
      .map((option) => ({
        id: option.id.toString(),
        title: option.title,
        description: option.description,
        emojiUnicode: option.emojiUnicode,
        emojiId: option.emojiId?.toString() ?? null,
        roleIds: option.roleIds
          .map(String)
          .filter((roleId) => roleIds.has(roleId)),
        channelIds: liveChannels(option.channelIds),
      })),
  }));

  return {
    spaceId,
    enabled: settings?.enabled ?? false,
    mode: (settings?.mode ?? 0) as SpaceOnboardingMode,
    defaultChannelIds: liveChannels(settings?.defaultChannelIds ?? []),
    prompts: promptList,
    responses: responses.map((response) => response.optionId.toString()),
  };
}

const isListableChannel = (type: ChannelType) =>
  type !== ChannelType.Category && !isThreadChannelType(type);

export async function assertOnboardingValid(
  space: APISpace,
  body: PutSpaceOnboarding,
  actor: { isOwner: boolean; isAdmin: boolean; topRolePosition: number },
) {
  const channelsById = new Map(
    (space.channels ?? []).map((channel) => [String(channel.id), channel]),
  );
  const rolesById = new Map(
    (space.roles ?? []).map((role) => [String(role.id), role]),
  );
  const everyoneVisible = new Set(
    filterVisibleChannelsForUser(space, EVERYONE_PROBE_USER_ID, [
      String(space.id),
    ]).map((channel) => String(channel.id)),
  );
  const everyoneSendable = new Set(
    filterVisibleChannelsForUser(
      space,
      EVERYONE_PROBE_USER_ID,
      [String(space.id)],
      permissionFlags.ViewChannel | permissionFlags.SendMessages,
    ).map((channel) => String(channel.id)),
  );

  const assertChannel = (channelId: string, allowCategory = false) => {
    const channel = channelsById.get(channelId);
    if (
      !channel ||
      !(
        isListableChannel(channel.type) ||
        (allowCategory && channel.type === ChannelType.Category)
      )
    )
      throw new HttpException(HttpStatusCode.BadRequest, "Invalid channel");
  };
  const categoryChildren = (channelId: string) =>
    channelsById.get(channelId)?.type === ChannelType.Category
      ? (space.channels ?? [])
          .filter(
            (channel) =>
              String(channel.parentId) === channelId &&
              isListableChannel(channel.type),
          )
          .map((channel) => String(channel.id))
      : null;

  for (const channelId of body.defaultChannelIds) {
    assertChannel(channelId);
    if (!everyoneVisible.has(channelId))
      throw new HttpException(
        HttpStatusCode.BadRequest,
        "Default channels must be visible to everyone",
      );
  }

  const emojiIds = new Set<string>();
  for (const prompt of body.prompts)
    for (const option of prompt.options) {
      for (const channelId of option.channelIds) assertChannel(channelId, true);
      for (const roleId of option.roleIds) {
        const role = rolesById.get(roleId);
        if (!role || role.botUserId || roleId === String(space.id))
          throw new HttpException(HttpStatusCode.BadRequest, "Invalid role");
        if (!isRoleSafeForOnboarding(role))
          throw new HttpException(
            HttpStatusCode.BadRequest,
            `The role "${role.name}" has moderation or admin permissions and can't be given by an answer`,
          );
        if (
          !actor.isOwner &&
          !actor.isAdmin &&
          role.position >= actor.topRolePosition
        )
          throw new HttpException(
            HttpStatusCode.Forbidden,
            "Answers can only give roles below your highest role",
          );
      }
      if (option.emojiId) emojiIds.add(option.emojiId);
    }

  if (emojiIds.size > 0) {
    const found = await db
      .select({ id: expressionsTable.id })
      .from(expressionsTable)
      .where(
        and(
          eq(expressionsTable.spaceId, BigInt(space.id)),
          eq(expressionsTable.type, ExpressionType.Emoji),
          inArray(expressionsTable.id, [...emojiIds].map(BigInt)),
        ),
      );
    if (found.length !== emojiIds.size)
      throw new HttpException(HttpStatusCode.BadRequest, "Invalid emoji");
  }

  if (!body.enabled) return;

  const reachable = onboardingChannelIds(
    {
      mode: body.mode,
      defaultChannelIds: body.defaultChannelIds,
      prompts: body.prompts.map((prompt) => ({
        options: prompt.options.map((option) => ({
          channelIds: option.channelIds,
        })),
      })) as APIOnboardingPrompt[],
    },
    categoryChildren,
  );
  const visibleCount = reachable.filter((channelId) =>
    everyoneVisible.has(channelId),
  ).length;
  const sendableCount = reachable.filter((channelId) =>
    everyoneSendable.has(channelId),
  ).length;

  if (visibleCount < ONBOARDING_MIN_DEFAULT_CHANNELS)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      `Onboarding needs at least ${ONBOARDING_MIN_DEFAULT_CHANNELS} channels everyone can see`,
    );
  if (sendableCount < ONBOARDING_MIN_SENDABLE_CHANNELS)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      `Onboarding needs at least ${ONBOARDING_MIN_SENDABLE_CHANNELS} channels everyone can send messages in`,
    );
}

export async function saveSpaceOnboarding(
  spaceId: string,
  body: PutSpaceOnboarding,
) {
  const spaceKey = BigInt(spaceId);

  await db.transaction(async (tx) => {
    const [existingPrompts, existingOptions] = await Promise.all([
      tx
        .select({ id: spaceOnboardingPromptsTable.id })
        .from(spaceOnboardingPromptsTable)
        .where(eq(spaceOnboardingPromptsTable.spaceId, spaceKey)),
      tx
        .select({ id: spaceOnboardingOptionsTable.id })
        .from(spaceOnboardingOptionsTable)
        .where(eq(spaceOnboardingOptionsTable.spaceId, spaceKey)),
    ]);
    const knownPromptIds = new Set(
      existingPrompts.map((prompt) => prompt.id.toString()),
    );
    const knownOptionIds = new Set(
      existingOptions.map((option) => option.id.toString()),
    );

    const promptRows = body.prompts.map((prompt, promptIndex) => {
      const promptId =
        prompt.id && knownPromptIds.has(prompt.id)
          ? BigInt(prompt.id)
          : BigInt(Snowflake.generate());
      return {
        row: {
          id: promptId,
          spaceId: spaceKey,
          position: promptIndex,
          type: prompt.type,
          title: prompt.title,
          singleSelect: prompt.singleSelect,
          required: prompt.required,
          inOnboarding: prompt.inOnboarding,
        },
        options: prompt.options.map((option, optionIndex) => ({
          id:
            option.id && knownOptionIds.has(option.id)
              ? BigInt(option.id)
              : BigInt(Snowflake.generate()),
          promptId,
          spaceId: spaceKey,
          position: optionIndex,
          title: option.title,
          description: option.description || null,
          emojiUnicode: option.emojiUnicode ?? null,
          emojiId: option.emojiId ? BigInt(option.emojiId) : null,
          roleIds: [...new Set(option.roleIds)].map(BigInt),
          channelIds: [...new Set(option.channelIds)].map(BigInt),
        })),
      };
    });

    const keptPromptIds = promptRows.map((prompt) => prompt.row.id);
    const optionRows = promptRows.flatMap((prompt) => prompt.options);
    const keptOptionIds = optionRows.map((option) => option.id);

    await tx
      .delete(spaceOnboardingOptionsTable)
      .where(
        keptOptionIds.length > 0
          ? and(
              eq(spaceOnboardingOptionsTable.spaceId, spaceKey),
              notInArray(spaceOnboardingOptionsTable.id, keptOptionIds),
            )
          : eq(spaceOnboardingOptionsTable.spaceId, spaceKey),
      );
    await tx
      .delete(spaceOnboardingPromptsTable)
      .where(
        keptPromptIds.length > 0
          ? and(
              eq(spaceOnboardingPromptsTable.spaceId, spaceKey),
              notInArray(spaceOnboardingPromptsTable.id, keptPromptIds),
            )
          : eq(spaceOnboardingPromptsTable.spaceId, spaceKey),
      );

    if (promptRows.length > 0)
      await tx
        .insert(spaceOnboardingPromptsTable)
        .values(promptRows.map((prompt) => prompt.row))
        .onConflictDoUpdate({
          target: spaceOnboardingPromptsTable.id,
          set: {
            position: sql`excluded."position"`,
            type: sql`excluded."type"`,
            title: sql`excluded."title"`,
            singleSelect: sql`excluded."singleSelect"`,
            required: sql`excluded."required"`,
            inOnboarding: sql`excluded."inOnboarding"`,
          },
        });

    if (optionRows.length > 0)
      await tx
        .insert(spaceOnboardingOptionsTable)
        .values(optionRows)
        .onConflictDoUpdate({
          target: spaceOnboardingOptionsTable.id,
          set: {
            promptId: sql`excluded."promptId"`,
            position: sql`excluded."position"`,
            title: sql`excluded."title"`,
            description: sql`excluded."description"`,
            emojiUnicode: sql`excluded."emojiUnicode"`,
            emojiId: sql`excluded."emojiId"`,
            roleIds: sql`excluded."roleIds"`,
            channelIds: sql`excluded."channelIds"`,
          },
        });

    await tx
      .insert(spaceOnboardingTable)
      .values({
        spaceId: spaceKey,
        enabled: body.enabled,
        mode: body.mode,
        defaultChannelIds: [...new Set(body.defaultChannelIds)].map(BigInt),
      })
      .onConflictDoUpdate({
        target: spaceOnboardingTable.spaceId,
        set: {
          enabled: body.enabled,
          mode: body.mode,
          defaultChannelIds: [...new Set(body.defaultChannelIds)].map(BigInt),
          updatedAt: new Date(),
        },
      });
  });

  return getSpaceOnboarding(spaceId);
}

export interface MemberOnboardingResult {
  onboarding: APISpaceOnboarding;
  addedRoles: APIRole[];
  removedRoles: APIRole[];
  followsChanged: boolean;
}

export async function applyMemberOnboarding(
  space: APISpace,
  userId: string,
  optionIds: string[],
): Promise<MemberOnboardingResult> {
  const spaceId = String(space.id);
  const onboarding = await getSpaceOnboarding(spaceId);
  if (!onboarding.enabled && onboarding.prompts.length === 0)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "This space has no onboarding",
    );

  const selected = new Set(optionIds);
  const optionsById = new Map(
    onboarding.prompts.flatMap((prompt) =>
      prompt.options.map((option) => [option.id, { prompt, option }] as const),
    ),
  );
  for (const optionId of selected)
    if (!optionsById.has(optionId))
      throw new HttpException(HttpStatusCode.BadRequest, "Invalid answer");

  for (const prompt of onboarding.prompts)
    if (
      prompt.singleSelect &&
      prompt.options.filter((option) => selected.has(option.id)).length > 1
    )
      throw new HttpException(
        HttpStatusCode.BadRequest,
        `"${prompt.title}" takes only one answer`,
      );

  const rolesById = new Map(
    (space.roles ?? []).map((role) => [String(role.id), role]),
  );
  const rolesFor = (ids: Iterable<string>) => {
    const roleIds = new Set<string>();
    for (const optionId of ids) {
      const entry = optionsById.get(optionId);
      if (!entry) continue;
      for (const roleId of entry.option.roleIds) {
        const role = rolesById.get(roleId);
        if (role && roleId !== spaceId && isRoleSafeForOnboarding(role))
          roleIds.add(roleId);
      }
    }
    return roleIds;
  };

  const existingChannelIds = new Set(
    (space.channels ?? [])
      .filter(
        (channel) =>
          isListableChannel(channel.type) ||
          channel.type === ChannelType.Category,
      )
      .map((channel) => String(channel.id)),
  );

  const memberWhere = and(
    eq(spaceMembersTable.spaceId, BigInt(spaceId)),
    eq(spaceMembersTable.userId, BigInt(userId)),
  );

  const { addRoleIds, removeRoleIds, firstCompletion, followRows } =
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`onboarding:${spaceId}:${userId}`}, 0))`,
      );

      const [member] = await tx
        .select({ flags: spaceMembersTable.flags })
        .from(spaceMembersTable)
        .where(memberWhere);
      if (!member)
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You are not a member of this space",
        );

      const previousResponses = (
        await tx
          .select({ optionId: spaceMemberOnboardingResponsesTable.optionId })
          .from(spaceMemberOnboardingResponsesTable)
          .where(
            and(
              eq(spaceMemberOnboardingResponsesTable.spaceId, BigInt(spaceId)),
              eq(spaceMemberOnboardingResponsesTable.userId, BigInt(userId)),
            ),
          )
      )
        .map((row) => row.optionId.toString())
        .filter((optionId) => optionsById.has(optionId));
      const previousAnswers = new Set(previousResponses);

      const isFirstCompletion =
        hasOnboardingFlag(member.flags, "started") &&
        !hasOnboardingFlag(member.flags, "completed");

      for (const prompt of onboarding.prompts) {
        const answeredNow = prompt.options.some((option) =>
          selected.has(option.id),
        );
        const answeredBefore = prompt.options.some((option) =>
          previousAnswers.has(option.id),
        );
        if (
          prompt.required &&
          prompt.inOnboarding &&
          !answeredNow &&
          (isFirstCompletion || answeredBefore)
        )
          throw new HttpException(
            HttpStatusCode.BadRequest,
            `"${prompt.title}" needs an answer`,
          );
      }

      const previousRoleIds = rolesFor(previousResponses);
      const nextRoleIds = rolesFor(selected);

      const currentRoleIds = new Set(
        (
          await tx
            .select({ roleId: spaceMemberRolesTable.roleId })
            .from(spaceMemberRolesTable)
            .where(
              and(
                eq(spaceMemberRolesTable.spaceId, BigInt(spaceId)),
                eq(spaceMemberRolesTable.userId, BigInt(userId)),
              ),
            )
        ).map((row) => row.roleId.toString()),
      );

      const rolesToAdd = [...nextRoleIds].filter(
        (roleId) => !currentRoleIds.has(roleId),
      );
      const rolesToRemove = [...previousRoleIds].filter(
        (roleId) => !nextRoleIds.has(roleId) && currentRoleIds.has(roleId),
      );

      const followChannelIds = new Set<string>(
        isFirstCompletion ? onboarding.defaultChannelIds : [],
      );
      for (const optionId of selected)
        if (!previousAnswers.has(optionId))
          for (const channelId of optionsById.get(optionId)?.option
            .channelIds ?? [])
            followChannelIds.add(channelId);
      const channelsToFollow = [...followChannelIds].filter((channelId) =>
        existingChannelIds.has(channelId),
      );

      await tx
        .delete(spaceMemberOnboardingResponsesTable)
        .where(
          and(
            eq(spaceMemberOnboardingResponsesTable.spaceId, BigInt(spaceId)),
            eq(spaceMemberOnboardingResponsesTable.userId, BigInt(userId)),
          ),
        );
      if (selected.size > 0)
        await tx
          .insert(spaceMemberOnboardingResponsesTable)
          .values(
            [...selected].map((optionId) => ({
              spaceId: BigInt(spaceId),
              userId: BigInt(userId),
              optionId: BigInt(optionId),
            })),
          )
          .onConflictDoNothing();

      if (rolesToAdd.length > 0)
        await tx
          .insert(spaceMemberRolesTable)
          .values(
            rolesToAdd.map((roleId) => ({
              spaceId: BigInt(spaceId),
              userId: BigInt(userId),
              roleId: BigInt(roleId),
            })),
          )
          .onConflictDoNothing();
      if (rolesToRemove.length > 0)
        await tx
          .delete(spaceMemberRolesTable)
          .where(
            and(
              eq(spaceMemberRolesTable.spaceId, BigInt(spaceId)),
              eq(spaceMemberRolesTable.userId, BigInt(userId)),
              inArray(spaceMemberRolesTable.roleId, rolesToRemove.map(BigInt)),
            ),
          );

      if (channelsToFollow.length > 0)
        await tx
          .insert(spaceMemberChannelFollowsTable)
          .values(
            channelsToFollow.map((channelId) => ({
              spaceId: BigInt(spaceId),
              userId: BigInt(userId),
              channelId: BigInt(channelId),
              followed: true,
            })),
          )
          .onConflictDoUpdate({
            target: [
              spaceMemberChannelFollowsTable.spaceId,
              spaceMemberChannelFollowsTable.userId,
              spaceMemberChannelFollowsTable.channelId,
            ],
            set: { followed: true, updatedAt: new Date() },
          });

      const addedFlags =
        ONBOARDING_COMPLETED | (isFirstCompletion ? HIDE_UNFOLLOWED : 0n);
      await tx
        .update(spaceMembersTable)
        .set({ flags: sql`${spaceMembersTable.flags} | ${addedFlags}` })
        .where(memberWhere);

      return {
        addRoleIds: rolesToAdd,
        removeRoleIds: rolesToRemove,
        firstCompletion: isFirstCompletion,
        followRows: channelsToFollow,
      };
    });

  const roleList = (ids: string[]) =>
    ids
      .map((roleId) => rolesById.get(roleId))
      .filter((role): role is APIRole => Boolean(role));

  return {
    onboarding: { ...onboarding, responses: [...selected] },
    addedRoles: roleList(addRoleIds),
    removedRoles: roleList(removeRoleIds),
    followsChanged: firstCompletion || followRows.length > 0,
  };
}
