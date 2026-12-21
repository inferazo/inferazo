/**
 * Entry point of the sandbox image (bundled to sandbox/dist/runner.mjs). Reads the broker address and
 * the run token from the environment, runs the bot once and exits. Exit code 0 = finished or paused.
 */
import { runBot } from "./runner";

process.env.PI_OFFLINE = "1";
const brokerUrl = process.env.BROKER_URL;
const token = process.env.RUN_TOKEN;
if (!brokerUrl || !token) {
  console.error("BROKER_URL and RUN_TOKEN are required");
  process.exit(2);
}
// The token must not linger where tools or child processes could read it.
delete process.env.RUN_TOKEN;

runBot({ brokerUrl, token, allowScripts: true })
  .then((r) => {
    console.log(JSON.stringify({ msg: "run finished", paused: r.paused, error: r.error ?? null }));
    process.exit(0);
  })
  .catch((e) => {
    console.error(JSON.stringify({ msg: "runner failed", error: (e as Error).message }));
    process.exit(1);
  });
