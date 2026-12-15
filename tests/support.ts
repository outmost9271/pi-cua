import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Endpoint } from '../extension/config.ts';

const server = process.env.PI_CUA_SERVER_DIR || fileURLToPath(new URL('../../pi-cua-server/', import.meta.url));
export const dll = resolve(server, 'tests/fixture/bin/Release/net10.0/Fixture.dll');
export const key = () => randomBytes(32).toString('hex');
export function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-cua-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
export async function port() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const n = (server.address() as { port: number }).port;
  server.close(); await once(server, 'close');
  return n;
}
export async function until(test: () => boolean, failure = () => '等待超时', ms = 5000) {
  for (let i = 0; i < ms / 20; i++) { if (test()) return; await delay(20); }
  throw new Error(failure());
}
export async function stop(proc: ChildProcessWithoutNullStreams) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = once(proc, 'exit');
  proc.kill('SIGINT');
  const timeout = setTimeout(() => proc.kill('SIGKILL'), 3000);
  await exited;
  clearTimeout(timeout);
}
export async function fixture(t: TestContext, name = 'office', dir = directory(t), cert?: string) {
  const ep: Endpoint = { name, ip: '127.0.0.1', port: await port(), psk: key() };
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ listen: ep.ip, port: ep.port, psk: ep.psk, certificate: cert }));
  const proc = spawn('dotnet', [dll], { cwd: dir });
  let log = '';
  for (const stream of [proc.stderr, proc.stdout]) stream.on('data', data => { log += data; });
  t.after(() => stop(proc));
  const fingerprint = () => log.match(/sha256:[0-9a-f]{64}/)?.[0];
  await until(() => !!fingerprint() || proc.exitCode !== null, () => log, 12000);
  if (!fingerprint()) throw new Error(log);
  ep.fingerprint = fingerprint();
  return { dir, ep, log: () => log, proc, url: `wss://127.0.0.1:${ep.port}/cua` };
}
export function config(dir: string, ...endpoints: Endpoint[]) {
  const path = join(dir, 'cua.json');
  writeFileSync(path, JSON.stringify({ default: endpoints[0].name, endpoints }), { mode: 0o600 });
  return path;
}
