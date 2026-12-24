// This thread stays responsive when a native deserialize blocks the model's
// main thread. The private parent owns the only writable end of descriptor 4.
import {Socket} from "node:net";
import {parentPort} from "node:worker_threads";

const parent = new Socket({fd: 4, readable: true, writable: true});
const abort = () => process.kill(process.pid, "SIGKILL");
parent.once("end", abort);
parent.once("error", abort);
const sample = () => parent.write(process.memoryUsage.rss() + "\n");
parent.on("data", sample);
sample();
parentPort.postMessage("armed");
