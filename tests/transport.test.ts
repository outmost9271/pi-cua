import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { RpcClient } from '../extension/client.ts';
import { loadConfig } from '../extension/config.ts';
import { Pool } from '../extension/pool.ts';
import { config, directory, dll, fixture, key, stop, until } from './support.ts';

const signal = new AbortController().signal;

test('证书自动生成、复用、显式选择；损坏或显式路径缺失不允许悄悄重签', async t => {
  const dir = directory(t);
  const first = await fixture(t, 'first', dir);
  await stop(first.proc);
  const pfx = join(dir, 'server.pfx');
  assert.equal(statSync(pfx).mode & 0o777, 0o600);
  const second = await fixture(t, 'second', dir);
  assert.equal(first.ep.fingerprint, second.ep.fingerprint);
  await stop(second.proc);
  renameSync(pfx, join(dir, 'manual.pfx'));
  const explicit = await fixture(t, 'manual', dir, 'manual.pfx');
  assert.equal(explicit.ep.fingerprint, first.ep.fingerprint);
  await stop(explicit.proc);
  const fail = (certificate?: string) => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ listen: '127.0.0.1', port: 12345, psk: key(), certificate }));
    assert.equal(spawnSync('dotnet', [dll], { cwd: dir, timeout: 3000 }).status, 1);
  };
  fail('missing.pfx');
  writeFileSync(pfx, 'bad'); fail();
  assert.equal(readFileSync(pfx, 'utf8'), 'bad');
});

test('首次配对必须确认，拒绝或端点被替换不写入；成功后无界面复用；换证书不提示覆盖', async t => {
  const { dir, ep, log } = await fixture(t);
  const fresh = { ...ep, fingerprint: null };
  const path = config(dir, fresh);
  await assert.rejects(RpcClient.open(path, fresh, undefined, signal), /PIN_REQUIRED/);
  await assert.rejects(RpcClient.open(path, fresh, async () => false, signal), /未信任/);
  assert.equal(loadConfig(path).endpoints[0].fingerprint, null);
  await assert.rejects(RpcClient.open(path, fresh, async () => {
    config(dir, { ...fresh, psk: key() }); return true;
  }, signal), /变更/);
  config(dir, fresh);
  const client = await RpcClient.open(path, fresh, async (info, pin) => {
    assert.equal(pin, ep.fingerprint); assert.ok(!('psk' in info)); return true;
  }, signal);
  t.after(() => client.close());
  assert.deepEqual(loadConfig(path).endpoints[0], ep);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(await client.call('listApps', {}, signal), [{ id: 'test', name: '测试', isRunning: true }]);
  client.close(); await until(() => log().includes('RELEASE'));
  const again = await RpcClient.open(path, ep, undefined, signal);
  again.close();
  await assert.rejects(RpcClient.open(path, { ...ep, fingerprint: 'sha256:' + key() }, async () => assert.fail(), signal), /CERT_CHANGED/);
  assert.equal(loadConfig(path).endpoints[0].fingerprint, ep.fingerprint);
});

test('密钥错误、互斥控制权、参数校验、私有方法过滤、长消息和 RPC 错误', async t => {
  const { ep, dir, log } = await fixture(t);
  const path = config(dir, ep);
  await assert.rejects(RpcClient.open(path, { ...ep, psk: key() }, undefined, signal), /AUTH_FAILED/);
  const rpc = await RpcClient.open(path, ep, undefined, signal);
  t.after(() => rpc.close());
  await assert.rejects(RpcClient.open(path, ep, undefined, signal), /BUSY/);
  await assert.rejects(rpc.call('click', { x: 12 }, signal), /INVALID_ARGUMENT/);
  await assert.rejects(rpc.call('applicationIcons', { paths: [] }, signal), /METHOD_NOT_FOUND/);
  assert.doesNotMatch(log(), /CALL/);
  const long = '中文'.repeat(16000);
  await rpc.call('findApps', { query: long }, signal);
  await assert.rejects(rpc.call('findApps', { query: long.repeat(15) }, signal), /1 MiB/);
  await rpc.call('getCapabilities', {}, signal);
  assert.ok(!log().includes(ep.psk));
});

test('每次挑战不同，拒绝重放凭据，未经认证的操作不进入桌面分派器', async t => {
  const { url, ep, log } = await fixture(t);
  const connect = async () => {
    const ws = new WebSocket(url, { rejectUnauthorized: false }); // fixture only; probe raw protocol
    t.after(() => ws.terminate());
    const nonce = JSON.parse(String((await once(ws, 'message'))[0])).params.nonce;
    return { nonce, send: async (data: string) => {
      const reply = once(ws, 'message'); ws.send(data);
      return JSON.parse(String((await reply)[0]));
    }, close: () => ws.terminate() };
  };
  const a = await connect();
  const proof = createHmac('sha256', ep.psk).update(`pi-cua-v1\n${ep.fingerprint}\n${a.nonce}`).digest('base64');
  const auth = JSON.stringify({ jsonrpc: '2.0', id: 'auth', method: 'authenticate', params: { proof } });
  assert.equal((await a.send(auth)).result.version, 1);
  assert.equal((await a.send('{bad')).error.code, -32700);
  assert.equal((await a.send('{"jsonrpc":"2.0","id":"a","method":"listApps","params":{},"params":{}}')).error.code, -32600);
  a.close();
  const b = await connect();
  assert.notEqual(a.nonce, b.nonce);
  assert.equal((await b.send(auth)).error.data.code, 'AUTH_FAILED');
  const c = await connect();
  assert.equal((await c.send('{"jsonrpc":"2.0","id":"x","method":"listApps","params":{}}')).error.data.code, 'AUTH_FAILED');
  assert.doesNotMatch(log(), /CALL/);
});

test('取消及超时断开会话，服务端回收，输入请求不重放', async t => {
  const { dir, ep, log } = await fixture(t);
  const path = config(dir, ep);
  const pool = new Pool(path);
  t.after(() => pool.close());
  const abort = new AbortController();
  const pending = pool.run('apps', { query: 'slow' }, abort.signal);
  const rejection = assert.rejects(pending, /已取消/);
  await until(() => log().includes('CALL findApps'));
  abort.abort(); await rejection;
  await until(() => log().includes('RELEASE'));
  const rpc = await RpcClient.open(path, ep, undefined, signal);
  t.after(() => rpc.close());
  const { appHandle } = await rpc.call('getApp', { selector: 'test' }, signal) as { appHandle: string };
  await assert.rejects(rpc.call('click', { appHandle, windowId: '42', x: 0, y: 0, holdMs: 3000 }, signal, 200), /超时/);
  await until(() => log().split('RELEASE').length === 3);
  await pool.run('status', {});
  await assert.rejects(pool.run('windows', { appHandle }), /STALE_APP/);
  assert.equal(log().split('CALL click').length, 2);
});

test('配置拒绝宽松权限、重复设备、短密钥和损坏指纹', async t => {
  const dir = directory(t);
  const ep = { name: 'a', ip: '127.0.0.1', port: 9200, psk: key() };
  const path = config(dir, ep, ep);
  assert.throws(() => loadConfig(path), /重复/);
  config(dir, { ...ep, psk: 'short' }); assert.throws(() => loadConfig(path), /密钥/);
  config(dir, { ...ep, fingerprint: 'x' }); assert.throws(() => loadConfig(path), /指纹/);
  chmodSync(path, 0o644); assert.throws(() => loadConfig(path), /600/);
});
