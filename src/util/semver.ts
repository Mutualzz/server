export const parseSemver = (
  version: string,
): [number, number, number] | null => {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
};

const NUMERIC_IDENTIFIER = /^\d+$/;

const prereleaseOf = (version: string): string[] => {
  const match = /^\d+\.\d+\.\d+-([0-9A-Za-z.-]+)/.exec(version.trim());
  return match ? match[1].split(".") : [];
};

const comparePrerelease = (left: string[], right: string[]): number => {
  if (left.length === 0 || right.length === 0) {
    return right.length - left.length;
  }
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const leftIsNumber = NUMERIC_IDENTIFIER.test(left[i]);
    const rightIsNumber = NUMERIC_IDENTIFIER.test(right[i]);
    if (leftIsNumber && rightIsNumber) {
      const difference = Number(left[i]) - Number(right[i]);
      if (difference !== 0) return difference;
    } else if (leftIsNumber !== rightIsNumber) {
      return leftIsNumber ? -1 : 1;
    } else if (left[i] !== right[i]) {
      return left[i] < right[i] ? -1 : 1;
    }
  }
  return left.length - right.length;
};

export const semverGte = (a: string, b: string): boolean => {
  const parsedA = parseSemver(a);
  const parsedB = parseSemver(b);
  if (!parsedA || !parsedB) return false;

  for (let i = 0; i < 3; i++) {
    if (parsedA[i] > parsedB[i]) return true;
    if (parsedA[i] < parsedB[i]) return false;
  }

  return comparePrerelease(prereleaseOf(a), prereleaseOf(b)) >= 0;
};
