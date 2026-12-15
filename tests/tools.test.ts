import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Value } from 'typebox/value';
import extension from '../extension/index.ts';
import { Pool } from '../extension/pool.ts';
import { config, fixture, stop, until } from './support.ts';

const names = ['status', 'apps', 'open', 'windows', 'observe', 'move', 'click', 'drag', 'scroll', 'type', 'key', 'button', 'action']
  .map(x => 'cua_' + x).sort();

test('原生工具完整链路：注册、首次确认、全部 25 种操作、图片与坐标、控件快照、关闭清理', async t => {
  const { dir, ep, log } = await fixture(t);
  config(dir, { ...ep, fingerprint: null });
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => { if (prev) process.env.PI_CODING_AGENT_DIR = prev; else delete process.env.PI_CODING_AGENT_DIR; });
  const tools = new Map<string, ToolDefinition>();
  let shutdown: () => void = () => assert.fail('未注册清理');
  let interrupt: (event: { aborted: boolean }) => void = () => assert.fail('未注册中止清理');
  extension({
    on: (event: string, handler: () => void) => {
      if (event === 'session_shutdown') shutdown = handler;
      else if (event === 'agent_settled') interrupt = handler;
      else assert.fail(event);
    },
    registerTool: (tool: ToolDefinition) => { tools.set(tool.name, tool); },
  } as unknown as ExtensionAPI);
  t.after(() => shutdown());
  assert.deepEqual([...tools.keys()].sort(), names);
  let prompts = 0;
  const ctx = { hasUI: true, ui: { confirm: async (title: string, text: string) => {
    prompts++; assert.ok(title.includes(ep.name) && text.includes(ep.fingerprint!) && !text.includes(ep.psk)); return true;
  } } } as unknown as ExtensionToolContext;
  async function run(name: string, args: Record<string, unknown> = {}) {
    const tool = tools.get('cua_' + name)!;
    assert.ok(Value.Check(tool.parameters, args), `参数不匹配 ${name}`);
    const r = await tool.execute('1', args, undefined, undefined, ctx);
    assert.ok(!JSON.stringify(r).includes(ep.psk));
    const text = r.content[0];
    assert.equal(text.type, 'text');
    const data = JSON.parse(text.text.slice(text.text.indexOf('\n') + 1));
    return { data, image: r.content[1] };
  }
  assert.equal((await run('status', { list: true })).data[0].connected, false);
  assert.equal(prompts, 0);
  await run('status'); await run('apps'); await run('apps', { query: '测试' });
  const { data: opened } = await run('open', { selector: 'stopped' });
  const appHandle: string = opened.app.appHandle;
  assert.ok(opened.app.dispatched);
  const target = { appHandle, windowId: opened.windows[0].windowId };
  await run('windows', { appHandle, action: 'activate' }); await run('windows', { ...target, action: 'show' });
  const { data, image } = await run('observe', { ...target, mode: 'both' });
  assert.equal(image.type, 'image'); assert.equal(image.mimeType, 'image/png'); assert.equal(data.data, undefined);
  assert.equal(data.tree, '[1] 按钮');
  const xy = { ...target, frameId: data.frameId, x: 500, y: 250 };
  const move = await run('move', xy);
  assert.equal(move.data.args.x, 1); assert.equal(move.data.args.y, 0.5);
  const pixel = { ...xy, x: 0, y: 0, relative: false };
  await run('click', { ...pixel, mouseButton: 'left', clickCount: 2 });
  await assert.rejects(run('click', { ...pixel, x: 1 }), /应在/);
  await run('scroll', { ...xy, deltaLinesX: 0, deltaLinesY: -3 });
  await run('drag', { ...target, frameId: data.frameId, fromX: 50, fromY: 100, toX: 400, toY: 500 });
  const el = { ...target, elementId: '1', snapshotId: data.snapshotId };
  await run('click', el);
  for (const method of ['listActions', 'invoke']) await run('action', { ...el, method });
  await run('action', { method: 'getActionSchema', action: 'Toggle' });
  await run('action', { ...el, method: 'performAction', action: 'Toggle' });
  await run('action', { ...el, method: 'setValue', value: false });
  await run('action', { ...el, method: 'selectText', text: '内容' });
  await run('type', { ...target, text: '测试文本' });
  await run('type', { ...target, text: '粘贴', paste: true });
  await run('key', { ...target, key: 'a', modifiers: ['ctrl'] });
  for (const direction of ['down', 'up']) {
    await run('key', { ...target, key: 'a', direction });
    await run('button', { ...target, mouseButton: 'left', direction });
  }
  const after = await run('click', { ...xy, observe: true, delayMs: 1 });
  assert.equal(after.image.type, 'image'); assert.ok(after.data.action.dispatched);
  await assert.rejects(run('move', xy), /STALE_FRAME/);
  await assert.rejects(run('action', { ...el, method: 'invoke', snapshotId: 'stale' }), /STALE_SNAPSHOT/);
  assert.equal(prompts, 1);
  assert.equal(new Set([...log().matchAll(/CALL (\w+)/g)].map(m => m[1])).size, 25);
  interrupt({ aborted: true }); await until(() => log().includes('RELEASE'));
  await run('status');
  shutdown(); await until(() => log().split('RELEASE').length === 3);
});

test('多个端点可并行，同一设备从选择到观察严格串行，连接状态不交叉', async t => {
  const [a, b] = await Promise.all([fixture(t, 'a'), fixture(t, 'b')]);
  const pool = new Pool(config(a.dir, a.ep, b.ep));
  t.after(() => pool.close());
  const opened = (await pool.run('open', { selector: 'test' })).content[0];
  assert.equal(opened.type, 'text');
  const appHandle = JSON.parse(opened.text.slice(opened.text.indexOf('\n') + 1)).app.appHandle;
  await assert.rejects(pool.run('windows', { device: 'b', appHandle }), /STALE_APP/);
  const abort = new AbortController();
  const blocked = assert.rejects(pool.run('apps', { query: 'slow' }, abort.signal), /已取消/);
  await until(() => a.log().includes('CALL findApps'));
  const queuedAbort = new AbortController();
  const queued = assert.rejects(pool.run('status', { device: 'a' }, queuedAbort.signal), /aborted/);
  await pool.run('status', { device: 'b' });
  assert.doesNotMatch(a.log(), /CALL getCapabilities/); assert.match(b.log(), /CALL getCapabilities/);
  queuedAbort.abort(); abort.abort(); await Promise.all([blocked, queued]);
  await until(() => a.log().includes('RELEASE'));
  await pool.run('status', {});
  await assert.rejects(pool.run('windows', { appHandle }), /STALE_APP/);
});

const binary = process.env.PI_CUA_TEST_PI;
test('真实 Pi 二进制加载扩展并通过相同运行时发起 WSS 请求', { skip: !binary }, async t => {
  const { dir, ep } = await fixture(t);
  config(dir, ep);
  const path = (file: string) => fileURLToPath(new URL(file, import.meta.url));
  const proc = spawn(binary!, ['--mode', 'rpc', '--no-session', '--no-extensions', '--offline', '--no-mcp', '--no-skills',
    '--no-context-files', '-e', path('../extension/index.ts'), '-e', path('./pi-smoke.ts')], {
    cwd: dir, env: { HOME: dir, PI_CODING_AGENT_DIR: dir, PATH: process.env.PATH },
  });
  t.after(() => stop(proc));
  let output = '';
  for (const stream of [proc.stderr, proc.stdout]) stream.on('data', b => { output += b; });
  const report = join(dir, 'smoke.json');
  await until(() => existsSync(report) || proc.exitCode !== null, () => output, 15000);
  assert.ok(existsSync(report), output);
  const data = JSON.parse(readFileSync(report, 'utf8'));
  assert.ok(!data.error, data.error);
  assert.deepEqual(data.names.sort(), names); assert.match(data.status.content[0].text, /sessionLocked/);
});
