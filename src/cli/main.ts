import { Command } from "commander";
import { registerAccounts } from "./cmd-accounts.js";
import { registerClient } from "./cmd-client.js";
import { registerConfigure } from "./cmd-configure.js";
import { registerDocker } from "./cmd-docker.js";
import { registerKeys } from "./cmd-keys.js";
import { registerLogs } from "./cmd-logs.js";
import { registerModels } from "./cmd-models.js";
import { registerSetup } from "./cmd-setup.js";
import { registerStart } from "./cmd-start.js";
import { registerStatus } from "./cmd-status.js";
import { registerRevert, registerStop } from "./cmd-stop.js";
import { registerTelemetry } from "./cmd-telemetry.js";
import { registerUpdate } from "./cmd-update.js";
import { checkForUpdate, getCurrentVersion, printUpdateBanner } from "../utils/self-update.js";
const program = new Command();
program.name("cc-router")
  .description("Round-robin proxy for Claude Max OAuth tokens.\nDistributes Claude Code requests across multiple Claude Max accounts.")
  .version(getCurrentVersion())
  .addHelpText("after", `
Examples:
  $ cc-router setup              # First-time wizard
  $ cc-router start              # Start proxy
  $ cc-router status             # Live dashboard
  $ cc-router keys list          # List API keys
  $ cc-router accounts list      # Show configured accounts
  $ cc-router revert             # Restore client configuration
`);
registerSetup(program); registerStart(program); registerStop(program); registerRevert(program);
registerStatus(program); registerModels(program); registerAccounts(program); registerKeys(program);
registerConfigure(program); registerDocker(program); registerUpdate(program); registerClient(program);
registerTelemetry(program); registerLogs(program);
const webLinkOnly = process.argv[2] === "status" && process.argv.includes("--web");
if (!webLinkOnly && !process.env["NO_UPDATE_NOTIFIER"] && !process.env["CI"]) {
  checkForUpdate().then((check) => {
    if (check.updateAvailable) process.on("exit", () => printUpdateBanner(check));
  }).catch(() => {});
}
program.parse();
