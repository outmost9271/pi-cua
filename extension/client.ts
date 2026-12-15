import { createHash, createHmac, randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { connect, type TLSSocket } from 'node:tls';
import driver, { type Client } from 'websocket-driver';
import { savePin, type Endpoint } from './config.ts';

export type Confirm = (ep: Pick<Endpoint, 'name' | 'ip' | 'port'>, pin: string, signal: AbortSignal) => Promise<boolean>;
export type Params = Record<string, unknown>;
interface Pending { id: string; resolve: (value: unknown) => void; reject: (error: Error) => void }

export class RpcFailure extends Error {
  readonly code: string;
  readonly stage?: string;
  readonly exception?: string;
  readonly hresult?: string;

  constructor(code: string, message: string, data: Params) {
    super(`${code}: ${message.slice(0, 400)}`);
    this.code = code;
    if (typeof data.stage === 'string') this.stage = data.stage.slice(0, 100);
    if (typeof data.exception === 'string') this.exception = data.exception.slice(0, 100);
    if (typeof data.hresult === 'string' && /^0x[\da-f]{8}$/i.test(data.hresult)) this.hresult = data.hresult;
  }
}

// This is a pin-only trust store, not CA validation. Never upgrade, or send even a proof,
// on a different socket from the one whose leaf certificate we have just checked.
async function dial(ep: Endpoint, signal: AbortSignal) {
  signal.throwIfAborted();
  const socket = connect({ host: ep.ip, port: ep.port, minVersion: 'TLSv1.2', rejectUnauthorized: false });
  socket.on('error', () => {}); // the handshake and active client attach their own failure handlers
  try {
    await once(socket, 'secureConnect', { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
    const raw = socket.getPeerCertificate().raw;
    if (!raw?.length) throw new Error('服务端没有提供证书');
    const cert = new X509Certificate(raw);
    const now = Date.now();
    if (!(Date.parse(cert.validFrom) <= now && now < Date.parse(cert.validTo))) throw new Error('服务端证书不在有效期内');
    const pin = 'sha256:' + createHash('sha256').update(raw).digest('hex');
    if (ep.fingerprint != null && ep.fingerprint !== pin)
      throw new Error('CERT_CHANGED：服务器证书指纹不匹配，已停止连接，请在本机核对证书');
    return { socket, pin };
  } catch (error) { socket.destroy(); throw error; }
}

export class RpcClient {
  readonly endpoint: Endpoint;
  private readonly socket: TLSSocket;
  private readonly driver: Client;
  private pending?: Pending;
  private challenge = true;
  private heartbeat?: NodeJS.Timeout;
  private closed = false;

  static async open(path: string, ep: Endpoint, confirm: Confirm | undefined, signal: AbortSignal) {
    if (ep.fingerprint == null) {
      if (!confirm) throw new Error('PIN_REQUIRED：非交互模式必须预先填写证书指纹');
      const { socket, pin } = await dial(ep, signal);
      socket.destroy(); // the user may need longer than the server handshake deadline
      if (!await confirm({ name: ep.name, ip: ep.ip, port: ep.port }, pin, signal)) throw new Error('未信任服务器证书');
      signal.throwIfAborted();
      ep = savePin(path, ep, pin);
    }
    const { socket } = await dial(ep, signal);
    try {
      const client = new RpcClient(socket, ep);
      const auth = await client.wait('auth', signal, 12000, () => client.driver.start());
      if ((auth as { version?: number })?.version !== 1) throw new Error('CUA 协议版本不匹配');
      client.startHeartbeat();
      return client;
    } catch (error) { socket.destroy(); throw error; }
  }

  private constructor(socket: TLSSocket, ep: Endpoint) {
    this.endpoint = ep;
    this.socket = socket;
    const host = ep.ip.includes(':') ? `[${ep.ip}]` : ep.ip;
    this.driver = driver.client(`wss://${host}:${ep.port}/cua`, { maxLength: 32 * 1024 * 1024 });
    const fail = () => this.close();
    socket.on('error', fail).on('end', fail).on('close', fail);
    this.driver.on('error', fail).on('close', fail);
    this.driver.io.on('error', fail);
    this.driver.on('message', ({ data }: { data: unknown }) => {
      try { this.receive(data); } catch { this.close(new Error('无效的 CUA 响应，连接已关闭')); }
    });
    socket.pipe(this.driver.io).pipe(socket);
  }

  private receive(data: unknown) {
    if (typeof data !== 'string' || !this.pending) throw new Error();
    const message = JSON.parse(data);
    if (message?.jsonrpc !== '2.0') throw new Error();
    if (this.challenge) {
      const nonce = message.params?.nonce;
      if (message.method !== 'challenge' || message.params?.version !== 1 || typeof nonce !== 'string'
        || !/^[a-zA-Z0-9+/]{43}=$/.test(nonce)) throw new Error();
      this.challenge = false;
      const proof = createHmac('sha256', this.endpoint.psk)
        .update(`pi-cua-v1\n${this.endpoint.fingerprint}\n${nonce}`).digest('base64');
      this.driver.text(JSON.stringify({ jsonrpc: '2.0', id: 'auth', method: 'authenticate', params: { proof } }));
      return;
    }
    if (message.id !== this.pending.id || ('error' in message) === ('result' in message)) throw new Error();
    if ('error' in message) {
      const code = message.error?.data?.code;
      if (typeof code !== 'string' || !/^[A-Z0-9_]{1,64}$/.test(code)) throw new Error();
      this.pending.reject(new RpcFailure(code, String(message.error.message), message.error.data));
    } else this.pending.resolve(message.result);
  }

  private startHeartbeat() {
    if (this.closed) return;
    let received = true;
    this.heartbeat = setInterval(() => {
      if (!received) { this.close(); return; }
      received = false;
      this.driver.ping(randomUUID(), () => { received = true; });
    }, 15_000);
    this.heartbeat.unref();
  }

  get connected() { return !this.closed && !this.socket.destroyed; }
  close(reason = new Error('连接已断开，操作结果可能未知。请重新选择应用并观察，不要重放输入')) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    this.pending?.reject(reason);
    this.socket.destroy();
  }

  private async wait(id: string, signal: AbortSignal, timeout: number, start: () => void) {
    signal.throwIfAborted();
    if (this.pending || !this.connected) throw new Error('CUA 连接已关闭或正忙');
    const abort = () => this.close(new Error('操作已取消，结果可能未知，请重新观察'));
    const timer = setTimeout(() => this.close(new Error('CUA 请求超时，结果可能未知，请重新观察')), timeout);
    signal.addEventListener('abort', abort, { once: true });
    try {
      return await new Promise<unknown>((resolve, reject) => {
        this.pending = { id, resolve, reject };
        try { start(); } catch { this.close(new Error('CUA 请求发送失败')); }
      });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      this.pending = undefined;
    }
  }

  async call(method: string, params: Params, signal: AbortSignal, timeout = 65_000) {
    const id = randomUUID();
    const text = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    if (Buffer.byteLength(text) > 1024 * 1024) throw new Error('请求超过 1 MiB');
    return this.wait(id, signal, timeout, () => this.driver.text(text));
  }
}
