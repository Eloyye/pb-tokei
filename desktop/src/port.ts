import net from "node:net";
import { APP_HOST } from "./cli.js";

export type PortCheckResult = { readonly available: true } | { readonly available: false };

function hasErrnoCode(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

export function checkPortFree(port: number, host: string = APP_HOST): Promise<PortCheckResult> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    let settled = false;

    server.once("error", (error: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      if (hasErrnoCode(error) && (error.code === "EADDRINUSE" || error.code === "EACCES")) {
        resolve({ available: false });
        return;
      }
      reject(error);
    });

    server.once("listening", () => {
      if (settled) {
        return;
      }
      settled = true;
      server.close((closeError) => {
        if (closeError) {
          reject(closeError);
          return;
        }
        resolve({ available: true });
      });
    });

    server.listen({ host, port, exclusive: true });
  });
}
