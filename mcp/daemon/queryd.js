import {pathToFileURL} from "node:url";
import {runQuerydCli} from "./queryd-core.js";
import {ResidentQueryd} from "./queryd-residents.js";

export {
  QUERYD_SOCKET_FILE, QUERYD_LOCK_FILE, querydPaths, defaultModelVersions,
  acquireQuerydLease, heartbeatQuerydLease, releaseQuerydLease, probeSocketAlive, queryOnce,
} from "./queryd-core.js";
export {ResidentQueryd as Queryd};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = await runQuerydCli(process.argv, ResidentQueryd);
  if (typeof code === "number") process.exit(code);
}
