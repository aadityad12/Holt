/**
 * The speech service, holt-dictation.service: turns the owner's recordings into text on this
 * machine. It runs apart from Holt, as a user of its own and with no network, so that sound
 * cannot leave the machine and a crash in the native library does not take Holt down.
 *
 *     node speech-main.js <model.gguf> [socket path]
 *
 * Without a socket path it takes the listening socket from systemd (holt-dictation.socket).
 * After ten minutes without a recording it exits, which frees the model's memory; the socket
 * starts it again for the next one.
 */
import { loadRecognizer } from "./recognizer.js";
import { createSpeechServer } from "./speech-server.js";

const IDLE_MS = 10 * 60 * 1000;
/** The first descriptor systemd passes (sd_listen_fds). */
const SYSTEMD_FD = 3;

const [modelPath, socketPath] = process.argv.slice(2);
if (modelPath === undefined || (socketPath === undefined && process.env.LISTEN_FDS !== "1")) {
  process.stderr.write("usage: speech-main <model.gguf> [socket path], or one socket of systemd\n");
  process.exit(64);
}
const server = createSpeechServer({
  load: () => loadRecognizer(modelPath),
  idleMs: IDLE_MS,
  onIdle: () => {
    // Under systemd only: a service that somebody started by hand stays.
    if (socketPath === undefined) process.exit(0);
  },
  log: (line) => {
    process.stderr.write(`${line}\n`);
  },
});
server.on("error", () => {
  process.stderr.write("the socket could not be opened\n");
  process.exit(1);
});
if (socketPath === undefined) server.listen({ fd: SYSTEMD_FD });
else server.listen(socketPath);
