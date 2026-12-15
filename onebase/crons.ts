import { cronJobs } from "onebase/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval("health", { minutes: 1 }, internal.system.refresh);
crons.interval("watched folders", { minutes: 10 }, internal.watchedFolders.scanAll);

export default crons;
