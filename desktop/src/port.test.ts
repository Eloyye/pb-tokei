import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { checkPortFree } from "./port.js";

function listenEphemeral(): Promise<{ readonly server: net.Server; readonly port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Expected TCP address")));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

describe("checkPortFree", () => {
  const servers: net.Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server !== undefined && server.listening) {
        await closeServer(server);
      }
    }
  });

  it("reports busy while a listener holds the port and available once closed", async () => {
    const { server, port } = await listenEphemeral();
    servers.push(server);

    await expect(checkPortFree(port)).resolves.toEqual({ available: false });

    await closeServer(server);

    await expect(checkPortFree(port)).resolves.toEqual({ available: true });

    const rebound = net.createServer();
    servers.push(rebound);
    await new Promise<void>((resolve, reject) => {
      rebound.once("error", reject);
      rebound.listen({ host: "127.0.0.1", port, exclusive: true }, () => resolve());
    });
  });

  it("rejects on unexpected bind errors", async () => {
    await expect(checkPortFree(0, "192.0.2.1")).rejects.toThrow(/listen|EADDRNOTAVAIL|address/i);
  });
});
