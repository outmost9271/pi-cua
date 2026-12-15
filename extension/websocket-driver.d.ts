declare module 'websocket-driver' {
  import type { EventEmitter } from 'node:events';
  export interface Client extends EventEmitter {
    io: NodeJS.ReadWriteStream;
    start(): boolean;
    text(value: string): boolean;
    ping(value: string, onPong: () => void): boolean;
    close(): boolean;
  }
  const driver: { client(url: string, options: { maxLength: number }): Client };
  export default driver;
}
