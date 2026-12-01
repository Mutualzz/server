export const createConcurrencyLimit = (maxActive: number) => {
  const waiting: (() => void)[] = [];
  let active = 0;

  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };

  return async <Result>(task: () => Promise<Result>): Promise<Result> => {
    if (active < maxActive) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));

    try {
      return await task();
    } finally {
      release();
    }
  };
};
