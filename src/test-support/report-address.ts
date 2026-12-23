// Test-only preload for servers started by http-server.ts, loaded with --import
// before src/index.ts. Never import it elsewhere: it patches net.Server.
//
// When a server in the process starts listening, the preload sends the address that
// server object says it bound to the parent over the IPC channel, so the parent
// learns the port without depending on the wording of a log line.
import { Server, type AddressInfo } from 'node:net';

const listen = Server.prototype.listen;
Server.prototype.listen = function (this: Server, ...args: unknown[]) {
  this.once('listening', () => {
    const address = this.address();
    if (address && typeof address === 'object' && process.connected) {
      const { address: host, port } = address as AddressInfo;
      // The type must match LISTENING_MESSAGE in http-server.ts.
      process.send?.({ type: 'bookstack-mcp-test:listening', host, port });
    }
  });
  return (listen as (...a: unknown[]) => Server).apply(this, args);
} as typeof Server.prototype.listen;

// The channel is only for this report: it must not keep the server alive.
process.channel?.unref();
