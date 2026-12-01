"use strict";

const { EventEmitter } = require("node:events");

/**
 * docker-modem loads `ssh2` at import time, including for local sockets that never
 * open an SSH session. The native module cannot ship inside the single-file CLI.
 * This stub satisfies that import. `connect` reports the gap only if a command
 * actually selects the SSH transport.
 */
class FluxSsh2Unavailable extends EventEmitter {
  connect() {
    const error = new Error(
      "This flux build does not include the native ssh2 module. Docker over SSH (DOCKER_HOST=ssh://…) is not available from the installed CLI. Use a local Docker socket, or run flux from a checkout where ssh2 is installed.",
    );
    error.code = "FLUX_SSH2_UNAVAILABLE";
    this.emit("error", error);
  }
}

module.exports = { Client: FluxSsh2Unavailable };
