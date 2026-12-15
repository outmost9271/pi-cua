import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { RpcClient } from '../extension/client.ts';
import { config, directory, dll, fixture, key } from './support.ts';

const signal = new AbortController().signal;

test('拒绝通配监听、短密钥和错误端口', t => {
  const dir = directory(t);
  for (const change of [{ listen: '0.0.0.0' }, { listen: '::' }, { port: 65536 }, { psk: 'CHANGE_ME' }]) {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ listen: '127.0.0.1', psk: key(), port: 9210, ...change }));
    const run = spawnSync('dotnet', [dll], { cwd: dir, timeout: 3000 });
    assert.equal(run.status, 1);
  }
});

test('拒绝浏览器来源、超长认证帧和二进制帧，拒绝后仍能正常连接', async t => {
  const { url, dir, ep, log } = await fixture(t);
  const browser = new WebSocket(url, { rejectUnauthorized: false, origin: 'https://example.org' });
  const [error] = await once(browser, 'error');
  assert.match(error.message, /404/);
  for (const input of ['x'.repeat(4096), Buffer.from('data')]) {
    const ws = new WebSocket(url, { rejectUnauthorized: false });
    await once(ws, 'message');
    const close = once(ws, 'close', { signal: AbortSignal.timeout(3000) });
    ws.send(input); await close;
  }
  assert.doesNotMatch(log(), /CALL/);
  const client = await RpcClient.open(config(dir, ep), ep, undefined, signal);
  t.after(() => client.close());
  await client.call('getCapabilities', {}, signal);
});

test('长连接空闲跨越两轮心跳仍可调用', { skip: !process.env.PI_CUA_TEST_HEARTBEAT }, async t => {
  const { dir, ep } = await fixture(t);
  const client = await RpcClient.open(config(dir, ep), ep, undefined, signal);
  t.after(() => client.close());
  await delay(32_000);
  assert.ok(client.connected);
  await client.call('listApps', {}, signal);
});
