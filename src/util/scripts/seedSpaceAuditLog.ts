import "dotenv/config";

import {
  channelsTable,
  closeDatabase,
  db,
  rolesTable,
  spaceAuditLogTable,
  spaceMembersTable,
  spacesTable,
  startDatabase,
} from "@mutualzz/database";
import {
  ChannelType,
  ExpressionType,
  type APISpaceAuditLogChange,
  type SpaceAuditLogAction,
} from "@mutualzz/types";
import { and, eq, sql } from "drizzle-orm";
import { Snowflake } from "../Snowflake";

interface SeedEntry {
  actorId: bigint;
  action: SpaceAuditLogAction;
  targetId?: string | null;
  changes?: APISpaceAuditLogChange[];
  metadata?: Record<string, unknown>;
  reason?: string | null;
}

const SEED_TAG = "seed";
const SPREAD_MS = 7 * 24 * 60 * 60 * 1000;

const usage = () => {
  console.log(
    "Usage: pnpm audit:seed <spaceId> [--rounds=2]\n       pnpm audit:seed <spaceId> --remove",
  );
  process.exitCode = 1;
};

async function removeSeeded(spaceId: bigint) {
  const removed = await db
    .delete(spaceAuditLogTable)
    .where(
      and(
        eq(spaceAuditLogTable.spaceId, spaceId),
        sql`${spaceAuditLogTable.metadata}->>${SEED_TAG} = 'true'`,
      ),
    )
    .returning({ id: spaceAuditLogTable.id });

  console.log(`Removed ${removed.length} test audit log entries.`);
}

const buildEntries = (
  actors: bigint[],
  targets: bigint[],
  roles: { id: bigint; name: string }[],
  textChannels: { id: bigint; name: string | null }[],
  voiceChannel: { id: bigint; name: string | null } | undefined,
): SeedEntry[] => {
  const actor = (index: number) => actors[index % actors.length];
  const target = (index: number) => String(targets[index % targets.length]);
  const role = roles[0];
  const otherRole = roles[1] ?? roles[0];
  const channel = textChannels[0];
  const otherChannel = textChannels[1] ?? textChannels[0];
  const voice = voiceChannel ?? channel;

  return [
    {
      actorId: actor(0),
      action: "space.update",
      changes: [
        { key: "name", old: "Old Space Name", new: "New Space Name" },
        { key: "description", old: null, new: "A brand new description" },
        { key: "nsfw", old: false, new: true },
      ],
    },
    {
      actorId: actor(1),
      action: "channel.create",
      targetId: "1",
      metadata: { name: "test-channel" },
      changes: [
        { key: "name", new: "test-channel" },
        { key: "type", new: ChannelType.Text },
        { key: "topic", new: "Talk about tests here" },
      ],
    },
    {
      actorId: actor(0),
      action: "channel.update",
      targetId: String(channel?.id ?? "2"),
      metadata: { name: channel?.name ?? "general" },
      changes: [
        { key: "topic", old: "Old topic", new: "New topic" },
        { key: "rateLimitPerUser", old: 0, new: 10 },
        {
          key: "parentId",
          old: null,
          new: String(otherChannel?.id ?? "3"),
        },
      ],
    },
    {
      actorId: actor(2),
      action: "channel.delete",
      targetId: "4",
      metadata: { name: "old-announcements" },
      changes: [
        { key: "name", old: "old-announcements" },
        { key: "type", old: ChannelType.Text },
      ],
      reason: "Nobody used it",
    },
    {
      actorId: actor(1),
      action: "channel.delete",
      targetId: "5",
      metadata: { name: "Help with my build", thread: true },
    },
    {
      actorId: actor(0),
      action: "channel.overwrite_update",
      targetId: String(channel?.id ?? "2"),
      metadata: {
        name: channel?.name ?? "general",
        targetType: "role",
        overwriteTargetId: String(role?.id ?? "6"),
      },
      changes: [
        { key: "allow", old: "0", new: String((1n << 18n) | (1n << 29n)) },
        { key: "deny", old: String(1n << 23n), new: "0" },
      ],
    },
    {
      actorId: actor(2),
      action: "channel.overwrite_delete",
      targetId: String(otherChannel?.id ?? "3"),
      metadata: {
        name: otherChannel?.name ?? "random",
        targetType: "member",
        overwriteTargetId: target(0),
      },
      changes: [{ key: "allow", old: String(1n << 18n) }],
    },
    {
      actorId: actor(1),
      action: "thread.update",
      targetId: "7",
      metadata: { name: "Weekly screenshots" },
      changes: [
        { key: "archived", old: false, new: true },
        { key: "locked", old: false, new: true },
        { key: "autoArchiveMinutes", old: 1440, new: 4320 },
      ],
    },
    {
      actorId: actor(0),
      action: "role.create",
      targetId: "8",
      changes: [
        { key: "name", new: "Helpers" },
        { key: "color", new: "#5865f2" },
        { key: "hoist", new: true },
        { key: "allow", new: String((1n << 20n) | (1n << 21n)) },
      ],
    },
    {
      actorId: actor(0),
      action: "role.update",
      targetId: String(role?.id ?? "6"),
      metadata: { name: role?.name ?? "Moderators" },
      changes: [
        { key: "name", old: "Mods", new: role?.name ?? "Moderators" },
        { key: "color", old: "#ff0000", new: "#00ff88" },
        { key: "mentionable", old: false, new: true },
        {
          key: "allow",
          old: String(1n << 9n),
          new: String((1n << 9n) | (1n << 10n) | (1n << 7n)),
        },
      ],
    },
    {
      actorId: actor(2),
      action: "role.delete",
      targetId: "9",
      metadata: { name: "Old Event Team" },
      changes: [{ key: "name", old: "Old Event Team" }],
      reason: "The event is over",
    },
    {
      actorId: actor(0),
      action: "member.role_add",
      targetId: target(0),
      metadata: {
        roleId: String(role?.id ?? "6"),
        roleName: role?.name ?? "Moderators",
      },
    },
    {
      actorId: actor(1),
      action: "member.role_remove",
      targetId: target(1),
      metadata: {
        roleId: String(otherRole?.id ?? "6"),
        roleName: otherRole?.name ?? "Moderators",
      },
      reason: "Stepped down",
    },
    {
      actorId: actor(0),
      action: "member.kick",
      targetId: target(2),
      reason: "Spamming in general",
    },
    { actorId: actor(1), action: "member.kick", targetId: target(3) },
    {
      actorId: actor(0),
      action: "member.ban",
      targetId: target(0),
      metadata: { deleteMessageTimeframe: 86400, deletedMessageCount: 12 },
      reason: "Raid account",
    },
    {
      actorId: actor(2),
      action: "member.unban",
      targetId: target(1),
      metadata: { banReason: "Raid account" },
      reason: "Appeal accepted",
    },
    {
      actorId: actor(1),
      action: "member.voice_update",
      targetId: target(2),
      metadata: { movedToChannelId: String(voice?.id ?? "10") },
    },
    {
      actorId: actor(1),
      action: "member.voice_update",
      targetId: target(3),
      metadata: { disconnected: true },
    },
    {
      actorId: actor(0),
      action: "member.voice_update",
      targetId: target(0),
      changes: [
        { key: "spaceMute", old: false, new: true },
        { key: "spaceDeaf", old: false, new: true },
      ],
    },
    {
      actorId: actor(1),
      action: "invite.create",
      targetId: "testcode",
      changes: [
        { key: "maxUses", new: 10 },
        {
          key: "expiresAt",
          new: new Date(Date.now() + SPREAD_MS).toISOString(),
        },
      ],
    },
    {
      actorId: actor(1),
      action: "invite.update",
      targetId: "testcode",
      changes: [{ key: "maxUses", old: 10, new: 0 }],
    },
    { actorId: actor(2), action: "invite.delete", targetId: "oldcode" },
    {
      actorId: actor(0),
      action: "invite.delete",
      metadata: { all: true, count: 7 },
      reason: "Invites leaked",
    },
    ...[
      ExpressionType.Emoji,
      ExpressionType.Sticker,
      ExpressionType.Sound,
    ].flatMap((type, index): SeedEntry[] => [
      {
        actorId: actor(index),
        action: "expression.create",
        targetId: String(11 + index),
        metadata: { name: `test_${index}`, type },
        changes: [{ key: "name", new: `test_${index}` }],
      },
      {
        actorId: actor(index + 1),
        action: "expression.update",
        targetId: String(11 + index),
        metadata: { name: `renamed_${index}`, type },
        changes: [
          { key: "name", old: `test_${index}`, new: `renamed_${index}` },
          { key: "tags", old: [], new: ["fun", "test"] },
        ],
      },
      {
        actorId: actor(index + 2),
        action: "expression.delete",
        targetId: String(11 + index),
        metadata: { name: `renamed_${index}`, type },
      },
    ]),
    {
      actorId: actor(1),
      action: "message.delete",
      targetId: "14",
      metadata: { channelId: String(channel?.id ?? "2"), authorId: target(1) },
      reason: "Off topic",
    },
    {
      actorId: actor(0),
      action: "message.pin",
      targetId: "15",
      metadata: { channelId: String(channel?.id ?? "2"), authorId: target(2) },
    },
    {
      actorId: actor(0),
      action: "message.unpin",
      targetId: "15",
      metadata: { channelId: String(channel?.id ?? "2"), authorId: target(2) },
    },
    {
      actorId: actor(0),
      action: "theme.create",
      targetId: "16",
      metadata: { name: "Night Mode" },
      changes: [{ key: "name", new: "Night Mode" }],
    },
    {
      actorId: actor(2),
      action: "theme.update",
      targetId: "16",
      metadata: { name: "Night Mode" },
      changes: [
        {
          key: "colors",
          old: { primary: "#111111" },
          new: { primary: "#222222" },
        },
      ],
    },
    {
      actorId: actor(0),
      action: "theme.delete",
      targetId: "16",
      metadata: { name: "Night Mode" },
    },
    {
      actorId: actor(0),
      action: "bridge.create",
      targetId: "17",
      metadata: { name: "Survival", serverId: null },
    },
    ...[
      "settings",
      "server",
      "discord_bind",
      "discord_unbind",
      "voice_bind",
      "voice_unbind",
    ].map(
      (change, index): SeedEntry => ({
        actorId: actor(index),
        action: "bridge.update",
        metadata: { change },
      }),
    ),
    { actorId: actor(0), action: "bridge.token_rotate" },
    {
      actorId: actor(1),
      action: "bridge.player_kick",
      targetId: "069a79f4-44e9-4726-a5be-fca90e38aaf5",
      metadata: { minecraftName: "Notch" },
      reason: "Griefing",
    },
    {
      actorId: actor(1),
      action: "bridge.player_ban",
      targetId: "069a79f4-44e9-4726-a5be-fca90e38aaf5",
      metadata: { minecraftName: "Notch" },
    },
    {
      actorId: actor(2),
      action: "bridge.player_unban",
      targetId: "069a79f4-44e9-4726-a5be-fca90e38aaf5",
      metadata: { minecraftName: "Notch" },
    },
    { actorId: actor(0), action: "bridge.delete" },
  ];
};

async function seed(spaceId: bigint, rounds: number) {
  const space = await db.query.spacesTable.findFirst({
    where: eq(spacesTable.id, spaceId),
    columns: { id: true, ownerId: true, name: true },
  });

  if (!space) {
    console.error(`Space ${spaceId} not found.`);
    process.exitCode = 1;
    return;
  }

  const members = await db
    .select({ userId: spaceMembersTable.userId })
    .from(spaceMembersTable)
    .where(eq(spaceMembersTable.spaceId, spaceId))
    .limit(6);

  const others = members
    .map((member) => member.userId)
    .filter((userId) => userId !== space.ownerId);
  const actors = [space.ownerId, ...others.slice(0, 2)];
  const targets = others.length > 0 ? others : [space.ownerId];

  const roles = await db
    .select({ id: rolesTable.id, name: rolesTable.name })
    .from(rolesTable)
    .where(
      and(eq(rolesTable.spaceId, spaceId), sql`${rolesTable.id} <> ${spaceId}`),
    )
    .limit(2);

  const channels = await db
    .select({
      id: channelsTable.id,
      name: channelsTable.name,
      type: channelsTable.type,
    })
    .from(channelsTable)
    .where(eq(channelsTable.spaceId, spaceId));

  const textChannels = channels.filter(
    (channel) => channel.type === ChannelType.Text,
  );
  const voiceChannel = channels.find(
    (channel) => channel.type === ChannelType.Voice,
  );

  const template = buildEntries(
    actors,
    targets,
    roles,
    textChannels,
    voiceChannel,
  );
  const entries = Array.from({ length: rounds }, () => template).flat();
  const startedAt = Date.now() - SPREAD_MS;
  const stepMs = Math.floor(SPREAD_MS / entries.length);

  for (const [index, entry] of entries.entries()) {
    await db.insert(spaceAuditLogTable).values({
      id: BigInt(Snowflake.generate()),
      spaceId,
      actorId: entry.actorId,
      action: entry.action,
      targetId: entry.targetId ?? null,
      changes: entry.changes ?? [],
      metadata: { ...entry.metadata, [SEED_TAG]: true },
      reason: entry.reason ?? null,
      createdAt: new Date(startedAt + index * stepMs),
    });
  }

  console.log(
    `Added ${entries.length} test audit log entries to "${space.name}". Remove them with: pnpm audit:seed ${spaceId} --remove`,
  );
}

async function main() {
  const [spaceArgument, ...flags] = process.argv.slice(2);
  if (!spaceArgument || !/^\d+$/.test(spaceArgument)) return usage();

  const spaceId = BigInt(spaceArgument);
  const roundsFlag = flags.find((flag) => flag.startsWith("--rounds="));
  const rounds = Math.min(
    Math.max(Number(roundsFlag?.split("=")[1] ?? 2) || 2, 1),
    10,
  );

  console.log("Connecting to database...");
  await startDatabase();

  if (flags.includes("--remove")) return removeSeeded(spaceId);
  return seed(spaceId, rounds);
}

main()
  .catch((error) => {
    console.error("Audit log seed failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase();
    process.exit();
  });
