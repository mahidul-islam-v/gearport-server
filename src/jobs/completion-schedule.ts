import cron from "node-cron";

import { dhakaTimeZone } from "../marketplace/equipment.js";

export function startCompletionSchedule(
  runBatch: () => Promise<void>,
  onError: (error: unknown) => void = () =>
    console.error("GearPort could not run the rental completion job."),
) {
  let running: Promise<void> | undefined;

  function run() {
    running ??= Promise.resolve()
      .then(runBatch)
      .catch(onError)
      .finally(() => {
        running = undefined;
      });
    return running;
  }

  const task = cron.schedule("* * * * *", run, {
    timezone: dhakaTimeZone,
    noOverlap: true,
  });
  void run();

  return {
    run,
    async stop() {
      await task.destroy();
      await running;
    },
  };
}
