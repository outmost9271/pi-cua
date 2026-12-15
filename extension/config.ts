import { constants, closeSync, fstatSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Endpoint {
  name: string;
  ip: string;
  port: number;
  psk: string;
  fingerprint?: string | null;
}
export interface Config { default?: string; endpoints: Endpoint[] }

export function configPath() {
  return join(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'), 'cua.json');
}

export function loadConfig(path: string): Config {
  // Do not include JSON parser diagnostics: some engines quote the offending text, including keys.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let value: Config;
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 128 * 1024 || (info.mode & 0o077) || info.uid !== process.getuid?.())
      throw new Error('cua.json 应为当前用户所有的普通文件，权限 600，最大 128 KiB');
    try { value = JSON.parse(readFileSync(fd, 'utf8')); }
    catch { throw new Error('cua.json 不是有效的 JSON'); }
  } finally { closeSync(fd); }
  if (!Array.isArray(value?.endpoints) || !value.endpoints.length) throw new Error('cua.json 缺少 endpoints');
  const seen = new Set<string>();
  for (const item of value.endpoints) {
    if (!item || typeof item.name !== 'string' || !/^[\p{L}\p{N}_.-]{1,64}$/u.test(item.name) || seen.has(item.name)
      || typeof item.ip !== 'string' || !isIP(item.ip) || item.ip.includes('%') || !Number.isInteger(item.port)
      || item.port < 1 || item.port > 65535 || typeof item.psk !== 'string' || !item.psk.trim()
      || Buffer.byteLength(item.psk) < 32 || Buffer.byteLength(item.psk) > 256)
      throw new Error('cua.json 端点名称、IP、端口或密钥无效，名称不得重复，密钥需 32 至 256 字节');
    if (item.fingerprint != null) {
      if (typeof item.fingerprint !== 'string' || !/^sha256:[\da-f]{64}$/i.test(item.fingerprint))
        throw new Error('指纹格式应为 sha256: 后接 64 位十六进制摘要');
      item.fingerprint = item.fingerprint.toLowerCase();
    }
    seen.add(item.name);
  }
  if (value.default !== undefined && !seen.has(value.default)) throw new Error('默认设备不存在');
  return value;
}

export function sameEndpoint(a: Endpoint, b: Endpoint) {
  return a.name === b.name && a.ip === b.ip && a.port === b.port && a.psk === b.psk && a.fingerprint === b.fingerprint;
}

// Serialize short read-modify-replace transactions even across two Pi processes. Never overwrite a different pin.
export function savePin(path: string, endpoint: Endpoint, pin: string): Endpoint {
  const lock = path + '.lock';
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(lock, 'wx', 0o600);
  try {
    const cfg = loadConfig(path);
    const current = cfg.endpoints.find(x => x.name === endpoint.name);
    if (!current || !sameEndpoint(current, endpoint) || current.fingerprint != null)
      throw new Error('确认期间端点已变更，请重新连接');
    current.fingerprint = pin;
    const out = openSync(temp, 'wx', 0o600);
    try { writeFileSync(out, JSON.stringify(cfg, null, 2) + '\n'); fsyncSync(out); }
    finally { closeSync(out); }
    renameSync(temp, path);
    return current;
  } finally {
    closeSync(fd);
    rmSync(temp, { force: true });
    rmSync(lock, { force: true });
  }
}
