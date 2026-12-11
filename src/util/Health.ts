import { existsSync, readFileSync } from "fs";
import path from "path";
import { withTimeout } from "./Helpers";

const CHECK_TIMEOUT_MS = 2000;

export type HealthCheck = () => unknown;

export interface HealthCheckResult {
  status: "ok" | "error";
  ms: number;
}

const readPackageVersion = () => {
  let directory = import.meta.dirname;
  while (true) {
    const packagePath = path.join(directory, "package.json");
    if (existsSync(packagePath))
      return (
        (JSON.parse(readFileSync(packagePath, "utf8")) as { version?: string })
          .version ?? null
      );
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
};

export const buildInfo = {
  version: readPackageVersion(),
  commit: process.env.GIT_SHA || null,
};

export const liveHealth = () => ({
  status: "ok" as const,
  uptime: process.uptime(),
  ...buildInfo,
});

export const runHealthChecks = async (checks: Record<string, HealthCheck>) => {
  const entries = await Promise.all(
    Object.entries(checks).map(async ([name, check]) => {
      const started = performance.now();
      let failure: unknown = null;
      try {
        await withTimeout(Promise.resolve().then(check), CHECK_TIMEOUT_MS);
      } catch (error) {
        failure = error ?? "failed";
      }
      const result: HealthCheckResult = {
        status: failure === null ? "ok" : "error",
        ms: Math.round(performance.now() - started),
      };
      return { name, result, failure };
    }),
  );

  const results: Record<string, HealthCheckResult> = {};
  const failures: Record<string, unknown> = {};
  for (const { name, result, failure } of entries) {
    results[name] = result;
    if (failure !== null) failures[name] = failure;
  }

  const healthy = Object.keys(failures).length === 0;

  return {
    healthy,
    failures,
    body: {
      status: healthy ? ("ok" as const) : ("fail" as const),
      uptime: process.uptime(),
      ...buildInfo,
      checks: results,
    },
  };
};
