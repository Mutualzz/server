import { redis } from "../../../src/util/Redis.ts";
import { remote, startServiceCalls } from "../../../src/util/Services.ts";
import { startSweeper } from "../../../src/gateway/util/Sweeper.ts";

const countCall = remote("gateway", "test.countCall", async () =>
  redis.incr("test:calls"),
);

const role = process.env.TEST_ROLE;

await startServiceCalls();

if (role === "caller") {
  for (let i = 0; i < 5; i++) await countCall();
  process.stdout.write("done\n");
  process.exit(0);
}

startSweeper("TestSweeper", 200, async () => {
  await redis.incr("test:sweeps");
  return 1;
});
process.stdout.write("ready\n");
