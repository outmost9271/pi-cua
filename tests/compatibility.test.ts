import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { RpcClient, RpcFailure } from '../extension/client.ts';
import { Pool } from '../extension/pool.ts';
import { config, dll, fixture } from './support.ts';

test('原生策略：应用标识、浮层筛选、DWM 裁边、剪贴板事务', () => {
  const check = spawnSync('dotnet', [dll, '--policies'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.match(check.stdout, /PASS empty clipboard restored/);
});

function data(result: Awaited<ReturnType<Pool['run']>>) {
  const text = result.content[0];
  assert.equal(text.type, 'text');
  return JSON.parse(text.text.slice(text.text.indexOf('\n') + 1));
}

test('选择时二次检查已有窗口、只连接和显式新实例均按预期工作', async t => {
  const { dir, ep, log } = await fixture(t);
  const pool = new Pool(config(dir, ep));
  t.after(() => pool.close());
  const attached = data(await pool.run('open', { selector: 'late-window' }));
  assert.equal(attached.app.running, true);
  assert.equal(attached.windows[1].ownerWindowId, attached.windows[0].windowId);
  assert.equal(data(await pool.run('open', { selector: 'stopped', launchIfMissing: false })).app.running, false);
  await assert.rejects(pool.run('open', { selector: 'test', newInstance: true, launchIfMissing: false }), /只连接/);
  assert.doesNotMatch(log(), /CALL launchApp/);
  await pool.run('open', { selector: 'test', newInstance: true });
  assert.equal(log().split('CALL launchApp').length, 2);
});

test('连接旧服务端时不覆盖剪贴板', async t => {
  const { dir, ep, log } = await fixture(t);
  const pool = new Pool(config(dir, ep));
  t.after(() => pool.close());
  const { appHandle } = data(await pool.run('open', { selector: 'legacy' })).app;
  await assert.rejects(pool.run('type', { appHandle, windowId: '42', paste: true, text: 'test' }), /不支持剪贴板恢复/);
  assert.doesNotMatch(log(), /CALL paste/);
});

test('截图报错保留阶段、异常类型和 HRESULT，不泄露原始异常消息', async t => {
  const { dir, ep, log } = await fixture(t);
  const signal = new AbortController().signal;
  const client = await RpcClient.open(config(dir, ep), ep, undefined, signal);
  t.after(() => client.close());
  const { appHandle } = await client.call('getApp', { selector: 'test' }, signal) as { appHandle: string };
  await assert.rejects(client.call('screenshot', { appHandle, windowId: '43' }, signal), e => {
    assert.ok(e instanceof RpcFailure);
    assert.equal(e.code, 'CAPTURE_FAILED');
    assert.equal(e.exception, 'ArgumentException');
    assert.equal(e.hresult, '0x80070057');
    assert.equal(e.stage, 'screenshot.print.paint');
    assert.doesNotMatch(e.message, /must-not-leak/);
    return true;
  });
  assert.doesNotMatch(log(), /must-not-leak/);
});

test('联合观察显示关联浮层，截图失败保留树和操作结果，不吞掉过期窗口错误', async t => {
  const { dir, ep, log } = await fixture(t);
  const pool = new Pool(config(dir, ep));
  t.after(() => pool.close());
  const { appHandle } = data(await pool.run('open', { selector: 'test' })).app;
  const parent = data(await pool.run('observe', { appHandle, windowId: '42', mode: 'both' }));
  assert.equal(parent.relatedWindows[0].windowId, '43');
  assert.equal(parent.captureMethod, 'wgc');
  const popup = { appHandle, windowId: '43' };
  const child = data(await pool.run('observe', { ...popup, mode: 'both' }));
  assert.match(child.screenshotError, /CAPTURE_FAILED/);
  assert.equal(child.tree, '[1] 按钮');
  await assert.rejects(pool.run('click', { ...popup, frameId: child.frameId, relative: false, x: 0, y: 0 }), /像素/);
  const action = data(await pool.run('action', { ...popup, snapshotId: child.snapshotId, elementId: '1', method: 'invoke', observe: true, delayMs: 0 }));
  assert.ok(action.action.dispatched);
  assert.match(action.screenshotError, /CAPTURE_FAILED/);
  assert.equal(log().split('CALL invoke').length, 2);
  await assert.rejects(pool.run('observe', { appHandle, windowId: '44', mode: 'both' }), /WINDOW_CHANGED/);
});
