import { existsSync } from "node:fs";
import path from "node:path";

const findServerRoot = () => {
  let directory = import.meta.dirname;
  while (true) {
    if (existsSync(path.join(directory, "package.json"))) return directory;
    const parent = path.dirname(directory);
    if (parent === directory) return process.cwd();
    directory = parent;
  }
};

export const SERVER_ROOT = findServerRoot();
