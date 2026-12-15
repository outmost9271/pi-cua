import { RpcClient, type Confirm, type Params } from './client.ts';
import { configPath, loadConfig, sameEndpoint } from './config.ts';
import { Desktop, result } from './desktop.ts';

export class Pool {
  private path: string;
  private lifetime = new AbortController();
  private desktops = new Map<string, Desktop>();
  private tails = new Map<string, Promise<void>>();

  constructor(path = configPath()) { this.path = path; }

  close() {
    this.lifetime.abort();
    for (const desktop of this.desktops.values()) desktop.rpc.close();
    this.desktops.clear();
  }

  async run(tool: string, args: Params, cancel?: AbortSignal, confirm?: Confirm) {
    const signal = cancel ? AbortSignal.any([cancel, this.lifetime.signal]) : this.lifetime.signal;
    signal.throwIfAborted();
    const cfg = loadConfig(this.path);
    for (const [name, { rpc }] of this.desktops) {
      if (!rpc.connected || !cfg.endpoints.some(ep => sameEndpoint(ep, rpc.endpoint))) {
        rpc.close(); this.desktops.delete(name);
      }
    }
    if (tool === 'status' && args.list) return result('本地配置', cfg.endpoints.map(({ name }) => ({
      name, default: name === (cfg.default ?? cfg.endpoints[0].name), connected: this.desktops.has(name),
    })));
    const name = args.device ?? cfg.default ?? cfg.endpoints[0].name;
    if (typeof name !== 'string' || !cfg.endpoints.some(ep => ep.name === name)) throw new Error('设备不存在，可用 cua_status(list=true) 查询');
    // Serialize entire operations (including click + delayed observe) on one device, not across devices.
    const prior = this.tails.get(name) ?? Promise.resolve();
    const next = prior.then(async () => {
      signal.throwIfAborted();
      const ep = loadConfig(this.path).endpoints.find(e => e.name === name);
      if (!ep) throw new Error('设备已移除');
      let desktop = this.desktops.get(name);
      if (!desktop?.rpc.connected || !sameEndpoint(ep, desktop.rpc.endpoint)) {
        desktop?.rpc.close();
        this.desktops.delete(name);
        const rpc = await RpcClient.open(this.path, ep, confirm, signal);
        if (signal.aborted) { rpc.close(); signal.throwIfAborted(); }
        desktop = new Desktop(rpc);
        this.desktops.set(name, desktop);
      }
      return desktop.run(tool, args, signal);
    });
    const tail = next.then(() => {}, () => {});
    this.tails.set(name, tail);
    try { return await next; }
    finally { if (this.tails.get(name) === tail) this.tails.delete(name); }
  }
}
