import { cronJobs } from "onebase/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval("health", { minutes: 1 }, internal.system.refresh);
crons.interval("sync scheduler", { minutes: 1 }, internal.sync.tick);

export default crons;
