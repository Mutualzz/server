import {
  db,
  expressionsTable,
  spaceGuideResourcesTable,
  spaceGuideTable,
  spaceGuideTodosTable,
  spaceMemberGuideTodosTable,
} from "@mutualzz/database";
import { permissionFlags } from "@mutualzz/bitfield";
import {
  type APISpace,
  type APISpaceGuide,
  ChannelType,
  ExpressionType,
  HttpException,
  HttpStatusCode,
  isThreadChannelType,
  SpaceGuideTodoAction,
} from "@mutualzz/types";
import type { PutSpaceGuide } from "@mutualzz/validators";
import { and, asc, eq, inArray, isNotNull, notInArray, sql } from "drizzle-orm";
import { getEveryoneRole, getMember, getMemberRoles } from "./Helpers.ts";
import { filterVisibleChannelsForUser } from "./permissions/util";
import { Snowflake } from "./Snowflake";
import { deleteSpaceImage, storeSpaceImage } from "./spaceImages.ts";

const EVERYONE_PROBE_USER_ID = 0n;

export interface SpaceGuideImageFile {
  buffer: Uint8Array;
  mimetype: string;
}

export async function getSpaceGuide(
  spaceId: string,
  userId?: string,
): Promise<APISpaceGuide> {
  const spaceKey = BigInt(spaceId);
  const [settings, todos, resources, completed] = await Promise.all([
    db.query.spaceGuideTable.findFirst({
      where: eq(spaceGuideTable.spaceId, spaceKey),
    }),
    db
      .select()
      .from(spaceGuideTodosTable)
      .where(eq(spaceGuideTodosTable.spaceId, spaceKey))
      .orderBy(asc(spaceGuideTodosTable.position)),
    db
      .select()
      .from(spaceGuideResourcesTable)
      .where(eq(spaceGuideResourcesTable.spaceId, spaceKey))
      .orderBy(asc(spaceGuideResourcesTable.position)),
    userId
      ? db
          .select({ todoId: spaceMemberGuideTodosTable.todoId })
          .from(spaceMemberGuideTodosTable)
          .where(
            and(
              eq(spaceMemberGuideTodosTable.spaceId, spaceKey),
              eq(spaceMemberGuideTodosTable.userId, BigInt(userId)),
            ),
          )
      : Promise.resolve([]),
  ]);

  return {
    spaceId,
    enabled: settings?.enabled ?? false,
    welcomeAuthorId: settings?.welcomeAuthorId?.toString() ?? null,
    welcomeMessage: settings?.welcomeMessage ?? "",
    todos: todos.map((todo) => ({
      id: todo.id.toString(),
      title: todo.title,
      channelId: todo.channelId.toString(),
      action: todo.action as SpaceGuideTodoAction,
      emojiUnicode: todo.emojiUnicode,
      emojiId: todo.emojiId?.toString() ?? null,
    })),
    resources: resources.map((resource) => ({
      id: resource.id.toString(),
      channelId: resource.channelId.toString(),
      title: resource.title,
      description: resource.description,
      image: resource.image,
    })),
    completedTodoIds: completed.map((row) => row.todoId.toString()),
  };
}

const isListableChannel = (type: ChannelType) =>
  type !== ChannelType.Category && !isThreadChannelType(type);

async function canSignWelcome(space: APISpace, userId: string) {
  if (String(space.ownerId) === userId) return true;
  if (!(await getMember(String(space.id), userId))) return false;
  const [everyoneRole, memberRoles] = await Promise.all([
    getEveryoneRole(String(space.id)),
    getMemberRoles(String(space.id), userId),
  ]);
  let bits = BigInt(everyoneRole?.allow ?? 0n);
  for (const role of memberRoles) bits |= BigInt(role.allow);
  return (
    (bits & permissionFlags.Administrator) === permissionFlags.Administrator ||
    (bits & permissionFlags.ManageSpace) === permissionFlags.ManageSpace
  );
}

export async function assertSpaceGuideValid(
  space: APISpace,
  body: PutSpaceGuide,
  currentImages: Set<string>,
) {
  const channelsById = new Map(
    (space.channels ?? []).map((channel) => [String(channel.id), channel]),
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

  const assertPublicChannel = (channelId: string) => {
    const channel = channelsById.get(channelId);
    if (!channel || !isListableChannel(channel.type))
      throw new HttpException(HttpStatusCode.BadRequest, "Invalid channel");
    if (!everyoneVisible.has(channelId))
      throw new HttpException(
        HttpStatusCode.BadRequest,
        "Space Guide channels must be visible to everyone",
      );
  };

  for (const todo of body.todos) {
    assertPublicChannel(todo.channelId);
    if (
      todo.action === SpaceGuideTodoAction.Chat &&
      !everyoneSendable.has(todo.channelId)
    )
      throw new HttpException(
        HttpStatusCode.BadRequest,
        "A chat to-do needs a channel everyone can send messages in",
      );
  }

  for (const resource of body.resources) {
    assertPublicChannel(resource.channelId);
    if (everyoneSendable.has(resource.channelId))
      throw new HttpException(
        HttpStatusCode.BadRequest,
        "Resource pages need a read-only channel",
      );
    if (resource.image && !currentImages.has(resource.image))
      throw new HttpException(HttpStatusCode.BadRequest, "Invalid image");
  }

  if (
    body.welcomeAuthorId &&
    !(await canSignWelcome(space, body.welcomeAuthorId))
  )
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "The welcome message can only be signed by someone who can manage the space",
    );

  const emojiIds = new Set(
    body.todos
      .map((todo) => todo.emojiId)
      .filter((emojiId): emojiId is string => !!emojiId),
  );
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
}

export async function spaceGuideResourceImages(spaceId: string) {
  const rows = await db
    .select({ image: spaceGuideResourcesTable.image })
    .from(spaceGuideResourcesTable)
    .where(
      and(
        eq(spaceGuideResourcesTable.spaceId, BigInt(spaceId)),
        isNotNull(spaceGuideResourcesTable.image),
      ),
    );
  return [
    ...new Set(
      rows.map((row) => row.image).filter((image): image is string => !!image),
    ),
  ];
}

export async function saveSpaceGuide(
  spaceId: string,
  body: PutSpaceGuide,
  resourceImageFiles: Map<number, SpaceGuideImageFile>,
) {
  const spaceKey = BigInt(spaceId);
  const previousImages = await spaceGuideResourceImages(spaceId);

  const uploadedImages = new Map<number, string>();
  for (const [index, file] of resourceImageFiles) {
    if (!body.resources[index]) continue;
    uploadedImages.set(
      index,
      await storeSpaceImage("guideResource", spaceId, file),
    );
  }

  try {
    await writeSpaceGuide(spaceKey, body, uploadedImages);
  } catch (error) {
    for (const hash of uploadedImages.values())
      if (!previousImages.includes(hash))
        void deleteSpaceImage("guideResource", spaceId, hash);
    throw error;
  }

  const keptImages = new Set(await spaceGuideResourceImages(spaceId));
  for (const hash of previousImages)
    if (!keptImages.has(hash))
      void deleteSpaceImage("guideResource", spaceId, hash);

  return getSpaceGuide(spaceId);
}

async function writeSpaceGuide(
  spaceKey: bigint,
  body: PutSpaceGuide,
  uploadedImages: Map<number, string>,
) {
  await db.transaction(async (tx) => {
    const [existingTodos, existingResources] = await Promise.all([
      tx
        .select({ id: spaceGuideTodosTable.id })
        .from(spaceGuideTodosTable)
        .where(eq(spaceGuideTodosTable.spaceId, spaceKey)),
      tx
        .select({ id: spaceGuideResourcesTable.id })
        .from(spaceGuideResourcesTable)
        .where(eq(spaceGuideResourcesTable.spaceId, spaceKey)),
    ]);
    const knownTodoIds = new Set(existingTodos.map((todo) => String(todo.id)));
    const knownResourceIds = new Set(
      existingResources.map((resource) => String(resource.id)),
    );

    const todoRows = body.todos.map((todo, index) => ({
      id:
        todo.id && knownTodoIds.has(todo.id)
          ? BigInt(todo.id)
          : BigInt(Snowflake.generate()),
      spaceId: spaceKey,
      channelId: BigInt(todo.channelId),
      position: index,
      title: todo.title,
      action: todo.action,
      emojiUnicode: todo.emojiUnicode ?? null,
      emojiId: todo.emojiId ? BigInt(todo.emojiId) : null,
    }));
    const resourceRows = body.resources.map((resource, index) => ({
      id:
        resource.id && knownResourceIds.has(resource.id)
          ? BigInt(resource.id)
          : BigInt(Snowflake.generate()),
      spaceId: spaceKey,
      channelId: BigInt(resource.channelId),
      position: index,
      title: resource.title,
      description: resource.description || null,
      image: uploadedImages.get(index) ?? resource.image ?? null,
    }));

    const keptTodoIds = todoRows.map((todo) => todo.id);
    const keptResourceIds = resourceRows.map((resource) => resource.id);

    await tx
      .delete(spaceGuideTodosTable)
      .where(
        keptTodoIds.length > 0
          ? and(
              eq(spaceGuideTodosTable.spaceId, spaceKey),
              notInArray(spaceGuideTodosTable.id, keptTodoIds),
            )
          : eq(spaceGuideTodosTable.spaceId, spaceKey),
      );
    await tx
      .delete(spaceGuideResourcesTable)
      .where(
        keptResourceIds.length > 0
          ? and(
              eq(spaceGuideResourcesTable.spaceId, spaceKey),
              notInArray(spaceGuideResourcesTable.id, keptResourceIds),
            )
          : eq(spaceGuideResourcesTable.spaceId, spaceKey),
      );

    if (todoRows.length > 0)
      await tx
        .insert(spaceGuideTodosTable)
        .values(todoRows)
        .onConflictDoUpdate({
          target: spaceGuideTodosTable.id,
          set: {
            channelId: sql`excluded."channelId"`,
            position: sql`excluded."position"`,
            title: sql`excluded."title"`,
            action: sql`excluded."action"`,
            emojiUnicode: sql`excluded."emojiUnicode"`,
            emojiId: sql`excluded."emojiId"`,
          },
        });

    if (resourceRows.length > 0)
      await tx
        .insert(spaceGuideResourcesTable)
        .values(resourceRows)
        .onConflictDoUpdate({
          target: spaceGuideResourcesTable.id,
          set: {
            channelId: sql`excluded."channelId"`,
            position: sql`excluded."position"`,
            title: sql`excluded."title"`,
            description: sql`excluded."description"`,
            image: sql`excluded."image"`,
          },
        });

    const settings = {
      enabled: body.enabled,
      welcomeAuthorId: body.welcomeAuthorId
        ? BigInt(body.welcomeAuthorId)
        : null,
      welcomeMessage: body.welcomeMessage,
    };
    await tx
      .insert(spaceGuideTable)
      .values({ spaceId: spaceKey, ...settings })
      .onConflictDoUpdate({
        target: spaceGuideTable.spaceId,
        set: { ...settings, updatedAt: new Date() },
      });
  });
}

export async function completeSpaceGuideTodo(
  spaceId: string,
  userId: string,
  todoId: string,
) {
  const todo = await db.query.spaceGuideTodosTable.findFirst({
    columns: { id: true, action: true },
    where: and(
      eq(spaceGuideTodosTable.id, BigInt(todoId)),
      eq(spaceGuideTodosTable.spaceId, BigInt(spaceId)),
    ),
  });
  if (!todo)
    throw new HttpException(HttpStatusCode.NotFound, "To-do not found");
  if (todo.action !== SpaceGuideTodoAction.View)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "This to-do is done by sending a message in its channel",
    );

  await db
    .insert(spaceMemberGuideTodosTable)
    .values({
      todoId: todo.id,
      userId: BigInt(userId),
      spaceId: BigInt(spaceId),
    })
    .onConflictDoNothing();
}

export async function completeChatGuideTodos(
  spaceId: string,
  channelId: string,
  userId: string,
) {
  const todos = await db
    .select({ id: spaceGuideTodosTable.id })
    .from(spaceGuideTodosTable)
    .where(
      and(
        eq(spaceGuideTodosTable.channelId, BigInt(channelId)),
        eq(spaceGuideTodosTable.action, SpaceGuideTodoAction.Chat),
      ),
    );
  if (todos.length === 0) return;

  await db
    .insert(spaceMemberGuideTodosTable)
    .values(
      todos.map((todo) => ({
        todoId: todo.id,
        userId: BigInt(userId),
        spaceId: BigInt(spaceId),
      })),
    )
    .onConflictDoNothing();
}
