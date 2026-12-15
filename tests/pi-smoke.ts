// Test-only companion extension: exercise the installed Pi runtime without sending a prompt to any model.
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { writeFileSync } from 'node:fs';
import { Pool } from '../extension/pool.ts';

export default function smoke(pi: ExtensionAPI) {
  pi.on('session_start', async (_event, ctx) => {
    const pool = new Pool();
    try {
      const names = pi.getAllTools().map(t => t.name).filter(n => n.startsWith('cua_'));
      const status = await pool.run('status', {});
      writeFileSync('smoke.json', JSON.stringify({ names, status }));
    } catch (e) { writeFileSync('smoke.json', JSON.stringify({ error: String(e) })); }
    finally { pool.close(); ctx.shutdown(); }
  });
}
