import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";

function getFlag(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) {
    return undefined;
  }
  return process.argv[index + 1];
}

const mode = getFlag("--mode");
const portRaw = getFlag("--port");
const port = portRaw !== undefined ? Number(portRaw) : 0;
const delayMs = Number(getFlag("--delay-ms") ?? "0");
const pidFile = getFlag("--pid-file");
const grandchildPidFile = getFlag("--grandchild-pid-file");
const exitMarker = getFlag("--exit-marker");

if (pidFile !== undefined) {
  fs.writeFileSync(pidFile, String(process.pid), "utf8");
}

function startHealthServer(onExtraRequest) {
  let stdinOpen = true;
  process.stdin.on("end", () => {
    stdinOpen = false;
  });
  process.stdin.on("close", () => {
    stdinOpen = false;
  });
  process.stdin.resume();

  const server = http.createServer((req, res) => {
    if (req.url === "/api/rally-log") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ path: null, recent: [] }));
      return;
    }
    if (req.url === "/test-status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ pid: process.pid, stdinOpen }));
      return;
    }
    if (onExtraRequest !== undefined && onExtraRequest(req, res)) {
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const listen = () => {
    server.listen(port, "127.0.0.1");
  };

  if (delayMs > 0) {
    setTimeout(listen, delayMs);
  } else {
    listen();
  }

  return server;
}

if (mode === "healthy") {
  process.stdout.write("fake-backend starting\n");
  const server = startHealthServer();
  process.on("SIGTERM", () => {
    process.stderr.write("received SIGTERM\n");
    server.close(() => {
      process.exit(0);
    });
  });
} else if (mode === "grandchild") {
  process.on("SIGTERM", () => {});
  if (grandchildPidFile !== undefined) {
    fs.writeFileSync(grandchildPidFile, String(process.pid), "utf8");
  }
  setInterval(() => {}, 1_000);
} else if (mode === "ignore-sigterm") {
  process.on("SIGTERM", () => {});

  if (grandchildPidFile !== undefined) {
    spawn(
      process.execPath,
      [process.argv[1], "--mode", "grandchild", "--grandchild-pid-file", grandchildPidFile],
      {
        stdio: "ignore",
        detached: false,
      },
    );

    const waitForGrandchild = () => {
      if (
        fs.existsSync(grandchildPidFile) &&
        fs.readFileSync(grandchildPidFile, "utf8").trim().length > 0
      ) {
        startHealthServer();
        return;
      }
      setTimeout(waitForGrandchild, 10);
    };
    waitForGrandchild();
  } else {
    startHealthServer();
  }
} else if (mode === "leader-exits-grandchild-ignores-sigterm") {
  if (grandchildPidFile === undefined) {
    process.stderr.write(
      "leader-exits-grandchild-ignores-sigterm requires --grandchild-pid-file\n",
    );
    process.exit(2);
  }

  spawn(
    process.execPath,
    [process.argv[1], "--mode", "grandchild", "--grandchild-pid-file", grandchildPidFile],
    {
      stdio: "ignore",
      detached: false,
    },
  );

  let server = null;
  process.on("SIGTERM", () => {
    if (server !== null) {
      server.close();
    }
    process.exit(0);
  });

  const waitForGrandchild = () => {
    if (
      fs.existsSync(grandchildPidFile) &&
      fs.readFileSync(grandchildPidFile, "utf8").trim().length > 0
    ) {
      server = startHealthServer();
      return;
    }
    setTimeout(waitForGrandchild, 10);
  };
  waitForGrandchild();
} else if (mode === "crash") {
  const count = Number(getFlag("--stderr-lines") ?? "25");
  const exitCode = Number(getFlag("--exit-code") ?? "7");
  for (let i = 1; i <= count; i += 1) {
    process.stderr.write(`crash line ${String(i).padStart(2, "0")}\n`);
  }
  process.exit(exitCode);
} else if (mode === "hang") {
  process.stderr.write("starting without health endpoint\n");
  process.stdin.resume();
  const timer = setInterval(() => {}, 1_000);
  process.on("SIGTERM", () => {
    clearInterval(timer);
    process.exit(0);
  });
} else if (mode === "exit-on-stdin-eof") {
  process.on("SIGTERM", () => {});
  const server = startHealthServer();
  const handleEof = () => {
    if (exitMarker !== undefined) {
      fs.writeFileSync(exitMarker, "stdin-eof", "utf8");
    }
    server.close(() => {
      process.exit(0);
    });
  };
  process.stdin.once("end", handleEof);
  process.stdin.once("close", handleEof);
} else if (mode === "crash-after-ready") {
  const server = startHealthServer((req, res) => {
    if (req.method === "POST" && req.url === "/crash") {
      res.writeHead(204);
      res.end();
      process.stderr.write("fatal crash after startup\n");
      server.close(() => {
        process.exit(42);
      });
      return true;
    }
    return false;
  });
  process.on("SIGTERM", () => {
    server.close(() => {
      process.exit(0);
    });
  });
} else {
  process.stderr.write(`unknown mode: ${String(mode)}\n`);
  process.exit(2);
}
