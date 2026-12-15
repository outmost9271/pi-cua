import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Value } from 'typebox/value';
import extension from '../extension/index.ts';
import { Pool } from '../extension/pool.ts';
import { loadConfig, savePin } from '../extension/config.ts';

const random = () => randomBytes(32).toString('hex');

test('registers native tools without a network connection or commands', () => {
  const tools = new Map<string, ToolDefinition>();
  extension({
    registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
    on() {},
  } as unknown as ExtensionAPI);
  assert.equal(tools.size, 13);
  const schema = tools.get('cua_open')!.parameters;
  assert.ok(Value.Check(schema, { selector: 'test', launchIfMissing: false }));
  assert.ok(!Value.Check(schema, { selector: 'test', psk: 'not-a-tool-argument' }));
});

test('local listing does not connect or reveal configuration, and trust is per endpoint', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-cua-unit-'));
  const file = join(dir, 'cua.json');
  const pool = new Pool(file);
  t.after(() => { pool.close(); rmSync(dir, { recursive: true, force: true }); });
  const endpoints = ['first', 'second'].map((name, i) => ({ name, ip: '127.0.0.1', port: 9210 + i, psk: random(), fingerprint: null }));
  writeFileSync(file, JSON.stringify({ default: 'second', endpoints }), { mode: 0o600 });
  const r = await pool.run('status', { list: true });
  const display = JSON.stringify(r);
  assert.ok(!display.includes('127.0.0.1') && endpoints.every(ep => !display.includes(ep.psk)));
  assert.equal(r.content[0].type, 'text');
  assert.deepEqual(JSON.parse(r.content[0].text.split('\n').slice(1).join('\n')), [
    { name: 'first', default: false, connected: false }, { name: 'second', default: true, connected: false },
  ]);
  const pin = 'sha256:' + random();
  savePin(file, endpoints[0], pin);
  const saved = loadConfig(file);
  assert.equal(saved.endpoints[0].fingerprint, pin);
  assert.deepEqual(saved.endpoints[1], endpoints[1]);
  assert.throws(() => savePin(file, endpoints[0], 'sha256:' + random()));
  assert.equal(loadConfig(file).endpoints[0].fingerprint, pin);
  chmodSync(file, 0o644);
  assert.throws(() => loadConfig(file), /600/);
});
