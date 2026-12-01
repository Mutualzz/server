import { bridgeVoiceBindingsTable, db } from "@mutualzz/database";
import { and, eq } from "drizzle-orm";
import { sendToSocket, sessionsForBridge } from "./SessionRegistry";

export const listVoiceRoomNames = async (
  bridgeId: string,
  serverId: string,
) => {
  const rows = await db.query.bridgeVoiceBindingsTable.findMany({
    where: and(
      eq(bridgeVoiceBindingsTable.bridgeId, BigInt(bridgeId)),
      eq(bridgeVoiceBindingsTable.serverId, serverId),
    ),
  });
  const names = rows.map((row) => row.name).filter(Boolean);
  if (!names.includes("default")) names.unshift("default");
  return [...new Set(names)];
};

export const pushVoiceRooms = async (bridgeId: string, serverId: string) => {
  const sessions = [...sessionsForBridge(bridgeId)].filter(
    (session) => session.serverId === serverId,
  );
  if (sessions.length === 0) return;
  const voiceRooms = await listVoiceRoomNames(bridgeId, serverId);
  for (const session of sessions) {
    sendToSocket(session.socket, { op: "voice_rooms", d: { voiceRooms } });
  }
};
