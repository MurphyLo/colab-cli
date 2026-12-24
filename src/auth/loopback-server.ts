import * as http from 'http';
import { log } from '../logging/index.js';

export interface LoopbackHandler {
  handleRequest: (req: http.IncomingMessage, res: http.ServerResponse) => void;
}

export class LoopbackServer {
  private listen?: Promise<number>;
  private readonly server: http.Server;
  private isDisposed = false;
  private readonly sockets = new Set<http.IncomingMessage['socket']>();

  constructor(private readonly handler: LoopbackHandler) {
    this.server = http.createServer();
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
    this.server.on('request', (req, res) => {
      try {
        handler.handleRequest(req, res);
      } catch (err) {
        // Thrown from here it would be uncaught and abort the login, over a
        // malformed request that may not even come from the browser.
        log.debug('Login callback request failed:', err);
        if (!res.headersSent) res.writeHead(400);
        res.end('Bad Request');
      }
    });
  }

  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    if (!this.server.listening) return;
    this.server.close();
  }

  async start(port: number = 0): Promise<number> {
    if (this.isDisposed) {
      throw new Error('Local server has already been disposed');
    }
    if (this.listen) {
      return this.listen;
    }
    this.listen = new Promise<number>((resolve, reject) => {
      this.server.listen(port, '127.0.0.1', () => {
        const address = this.server.address();
        if (address && typeof address !== 'string') {
          resolve(address.port);
        } else {
          reject(new Error('Failed to acquire server port'));
        }
      });
    });
    return this.listen;
  }
}
