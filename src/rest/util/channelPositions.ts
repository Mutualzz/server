interface PositionedChannel {
  id: bigint;
  parentId: bigint | null;
  position: number;
}

export const findDisplacedChannels = (
  siblings: PositionedChannel[],
  takenPositions: Map<string, Set<number>>,
) => {
  const displaced: { id: bigint; previous: number; position: number }[] = [];

  for (const sibling of siblings) {
    const taken = takenPositions.get(String(sibling.parentId ?? "root"));
    if (!taken) continue;

    let position = sibling.position;
    while (taken.has(position)) position += 1;
    taken.add(position);

    if (position !== sibling.position)
      displaced.push({ id: sibling.id, previous: sibling.position, position });
  }

  return displaced.sort((first, second) => second.previous - first.previous);
};
