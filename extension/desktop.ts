import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { RpcClient, RpcFailure, type Params } from './client.ts';

type Frame = {
  id: string; width: number; height: number;
  image?: { width: number; height: number };
};
type Image = { type: 'image'; mimeType: 'image/png'; data: string };
type Result = { content: ({ type: 'text'; text: string } | Image)[]; details: { device: string } };

export function result(device: string, value: unknown, image?: Image): Result {
  const bytes = Buffer.from(JSON.stringify(value, null, 2));
  const lines = bytes.subarray(0, 48000).toString().split('\n');
  const clipped = bytes.length > 48000 || lines.length > 1900;
  const text = `设备：${device}\n` + lines.slice(0, 1900).join('\n') + (clipped ? '\n（已截断，请缩小查询范围）' : '');
  const content: Result['content'] = [{ type: 'text', text }];
  if (image) content.push(image);
  return { content, details: { device } };
}

function object(value: unknown): Params {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('服务端返回了不正确的对象');
  return value as Params;
}
function field(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value) throw new Error(`缺少 ${label}`);
  return value;
}
function size(bounds: unknown) {
  const { width, height } = object(bounds);
  if (typeof width !== 'number' || typeof height !== 'number' || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width < 1 || height < 1) throw new Error('窗口或图片尺寸无效');
  return { width, height };
}

// A Desktop belongs to one authenticated connection, never to a mutable global "current window".
export class Desktop {
  readonly rpc: RpcClient;
  private handles = new Set<string>();
  private frames = new Map<string, Frame>();
  private snapshots = new Map<string, string>();
  constructor(rpc: RpcClient) { this.rpc = rpc; }

  private point(input: Params, key: string) {
    const frame = this.frames.get(key);
    if (!frame || frame.id !== input.frameId) throw new Error('STALE_FRAME：请用 cua_observe 获取该窗口最新的 frameId');
    const relative = input.relative !== false;
    if (!relative && !frame.image) throw new Error('像素坐标需要先截图');
    const convert = (name: string, axis: 'width' | 'height') => {
      const x = input[name];
      const limit = relative ? 1000 : frame.image![axis];
      if (typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x >= limit) throw new Error(`${name} 应在 0 到 ${limit - 1} 之间`);
      input[name] = Math.min(x * frame[axis] / limit, frame[axis] - 1);
    };
    if ('fromX' in input) {
      convert('fromX', 'width'); convert('fromY', 'height'); convert('toX', 'width'); convert('toY', 'height');
    } else { convert('x', 'width'); convert('y', 'height'); }
    delete input.frameId;
    delete input.relative;
  }

  private async observe(p: Params, signal: AbortSignal, action?: unknown) {
    const { appHandle, windowId, mode = 'screenshot', ...options } = p;
    const key = `${appHandle}:${windowId}`;
    this.frames.delete(key);
    const target = { appHandle, windowId };
    const frameId = randomUUID();
    const output: Params = { action, ...target, frameId };
    let image: Image | undefined;
    let frame: Frame | undefined;
    let text: unknown;
    if (mode === 'tree' || mode === 'both') {
      this.snapshots.delete(key);
      try {
        const tree = object(await this.rpc.call('getState', { ...target, ...options }, signal));
        if (tree.windowId !== windowId || !Array.isArray(tree.windows)) throw new Error('辅助功能树窗口不符');
        const window = tree.windows.find(w => w?.windowId === windowId);
        if (window?.bounds?.width && window.bounds.height) frame = { id: frameId, ...size(window.bounds) };
        this.snapshots.set(key, field(tree.snapshotId, 'snapshotId'));
        Object.assign(output, { snapshotId: tree.snapshotId, focusedWindowId: tree.focusedWindowId,
          truncated: tree.truncated, hasUnreadableElements: tree.hasUnreadableElements, bounds: window?.bounds });
        const related = tree.windows.filter(w => w?.windowId !== windowId && w?.isOnScreen && (w.isAuxiliary || w.isPopup));
        if (related.length) output.relatedWindows = related.slice(0, 20);
        text = tree.tree;
      } catch (e) {
        if (mode !== 'both' || !(e instanceof RpcFailure) || !['UNSUPPORTED', 'AX_TIMEOUT', 'STALE_SNAPSHOT', 'NATIVE_OPERATION'].includes(e.code)) throw e;
        output.treeError = e.message;
      }
    }
    if (mode === 'screenshot' || mode === 'both') {
      let shot: Params;
      try { shot = object(await this.rpc.call('screenshot', target, signal)); }
      catch (e) {
        // A failed secondary observation is not a failed input. Keep the verified UIA result,
        // but never make stale window geometry or permission failures look like success.
        if (mode !== 'both' || text === undefined || !(e instanceof RpcFailure) || ![
          'CAPTURE_FAILED', 'CAPTURE_EMPTY', 'CAPTURE_BUSY', 'CAPTURE_LIMIT', 'SCREENSHOT_TIMEOUT',
          'NATIVE_OPERATION', 'UNSUPPORTED', 'INTERNAL_ERROR',
        ].includes(e.code)) throw e;
        if (frame) this.frames.set(key, frame);
        return result(this.rpc.endpoint.name, { ...output, screenshotError: e.message, tree: text });
      }
      const dims = size({ width: shot.pixelWidth, height: shot.pixelHeight });
      const data = field(shot.data, 'data');
      const header = Buffer.from(data.slice(0, 32), 'base64');
      if (shot.windowId !== windowId || shot.mimeType !== 'image/png' || header.length !== 24 ||
        header.readBigUInt64BE() !== 0x89504e470d0a1a0an || header.readUInt32BE(16) !== dims.width ||
        header.readUInt32BE(20) !== dims.height || Math.max(dims.width, dims.height) > 2000) throw new Error('窗口或 PNG 尺寸与元数据不匹配');
      frame = { id: frameId, ...size(shot.bounds), image: dims };
      Object.assign(output, { bounds: shot.bounds, screenshot: dims, captureMethod: shot.captureMethod });
      image = { type: 'image', mimeType: 'image/png', data };
    }
    if (frame) this.frames.set(key, frame);
    return result(this.rpc.endpoint.name, { ...output, tree: text }, image);
  }

  async run(tool: string, args: Params, signal: AbortSignal): Promise<Result> {
    const { device: _device, observe, delayMs, ...p } = args;
    const name = this.rpc.endpoint.name;
    const call = (method: string, params: Params) => this.rpc.call(method, params, signal);
    const { appHandle, windowId } = p;
    if (appHandle !== undefined && !this.handles.has(field(appHandle, 'appHandle')))
      throw new Error('STALE_APP：句柄不属于当前设备连接，请重新调用 cua_open');
    const key = `${appHandle}:${windowId}`;
    let method: string;
    switch (tool) {
      case 'status': return result(name, await call('getCapabilities', {}));
      case 'apps': return result(name, await call('query' in p ? 'findApps' : 'listApps', p));
      case 'open': {
        if (p.newInstance && p.launchIfMissing === false) throw new Error('只连接模式不能请求新实例');
        const selected = object(await call('getApp', { selector: p.selector }));
        const handle = field(selected.appHandle, 'appHandle');
        this.handles.add(handle);
        const target = { appHandle: handle };
        if (!p.newInstance) {
          const windows = await call('listWindows', target);
          if (!Array.isArray(windows) || typeof selected.running !== 'boolean') throw new Error('应用状态无效，未请求启动');
          if (selected.running || windows.length || p.launchIfMissing === false)
            return result(name, { app: { ...selected, running: selected.running || windows.length > 0 }, windows });
        }
        const app = await call('launchApp', target);
        return result(name, { app, windows: await call('listWindows', target) });
      }
      case 'windows': {
        if (p.action === 'activate') return result(name, await call('activate', { appHandle }));
        if (p.action === 'show') return result(name, await call('show', { appHandle, windowId }));
        return result(name, await call('listWindows', { appHandle }));
      }
      case 'observe': return this.observe(p, signal);
      case 'move': case 'click': case 'drag': case 'scroll':
        method = tool === 'move' ? 'mouseMove' : tool;
        if (tool === 'scroll' && !p.deltaLinesX && !p.deltaLinesY) throw new Error('滚动行数不能同时为零');
        if (tool === 'click' && p.clickCount === 2 && p.mouseButton && p.mouseButton !== 'left') throw new Error('仅支持左键双击');
        if ('elementId' in p) {
          if (['x', 'y', 'relative', 'frameId'].some(k => k in p)) throw new Error('控件目标与坐标目标不能混用');
        } else this.point(p, key);
        break;
      case 'button': method = 'toggleMouse'; break;
      case 'key': method = p.direction ? 'sendKeyEvent' : 'pressKey'; break;
      case 'type':
        if (p.paste) {
          const caps = object(await call('getCapabilities', {}));
          if (!caps.features || object(caps.features).clipboardRestore !== true)
            throw new Error('当前服务端不支持剪贴板恢复，未粘贴。请升级服务端或使用 paste=false');
        }
        method = p.paste ? 'paste' : 'typeText';
        delete p.paste;
        break;
      case 'action':
        method = field(p.method, 'method');
        if (!['listActions', 'invoke', 'performAction', 'getActionSchema', 'setValue', 'selectText'].includes(method)) throw new Error('无效的控件操作');
        delete p.method;
        if (method === 'getActionSchema') return result(name, await call(method, { action: p.action }));
        field(appHandle, 'appHandle'); field(windowId, 'windowId'); field(p.elementId, 'elementId');
        break;
      default: throw new Error('未知工具');
    }
    if ('elementId' in p && (typeof p.snapshotId !== 'string' || this.snapshots.get(key) !== p.snapshotId))
      throw new Error('STALE_SNAPSHOT：请先获取该窗口最新辅助功能树和 snapshotId');
    let response;
    try { response = await call(method, p); }
    catch (e) { this.frames.delete(key); this.snapshots.delete(key); throw e; }
    if (!observe) return result(name, response);
    try {
      await delay(Number(delayMs ?? 250), undefined, { signal });
      return await this.observe({ appHandle, windowId }, signal, response);
    } catch (error) {
      signal.throwIfAborted();
      return result(name, { action: response, appHandle, windowId, screenshotError: String(error),
        notice: '操作已有结果，仅后续截图失败，请单独观察，不要重复操作。' });
    }
  }
}
