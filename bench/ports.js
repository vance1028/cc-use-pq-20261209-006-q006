import { BenchError, digest, need } from '../lib/proof.js';
import { MAX_REVISION, PORT, STATUS_NAME } from './scenario.js';

export const MAX_ACTIVITY = 64;
const MAX_PENDING = 32;
export const IMPLICIT_SCREEN = 'panel';

function validStatus(value) {
  return Number.isInteger(value) && Object.hasOwn(STATUS_NAME, value);
}

function checkSlot(slot) {
  need(Number.isInteger(slot) && slot >= 0 && slot < 4, 'FIRMWARE_SLOT', '固件访问超出定义的非易失槽位', slot);
}

function blankDisplay() {
  return { request: null, status: 0, revision: 0 };
}

export class Station {
  #radio = true;
  #manual = false;
  #bulletin;
  #screens = new Map();
  #declared;
  #requestId = 0;
  #slots;
  #epoch = 0;
  #context;

  constructor(slots, screenIds) {
    this.#slots = [...slots];
    const ids = screenIds === undefined ? [IMPLICIT_SCREEN] : screenIds;
    this.#declared = screenIds !== undefined;
    for (const id of ids) {
      this.#screens.set(id, { id, generation: 0, pending: [], active: blankDisplay() });
    }
  }

  #primary() {
    return this.#screens.values().next().value;
  }

  attach(frame, image) {
    need(!this.#context, 'BENCH_STATE', '上一帧尚在执行');
    if (frame.reboot) {
      this.#epoch += 1;
      this.#bulletin = undefined;
      for (const screen of this.#screens.values()) screen.pending = [];
    }
    if (frame.radio !== undefined) this.#radio = frame.radio;
    if (frame.manual !== undefined) this.#manual = frame.manual;
    const delivered = !!frame.bulletin && this.#radio;
    if (delivered) this.#bulletin = frame.bulletin;

    // Snapshot each device before the frame's inputs touch it, then apply replacements.
    const entries = [];
    for (const screen of this.#screens.values()) {
      entries.push({
        id: screen.id,
        generationBefore: screen.generation,
        replaced: false,
        previous: screen.pending.map(item => item.request),
        displayBefore: { ...screen.active },
        displayAfter: null,
        acknowledged: null,
        pending: null,
        requests: [],
      });
    }
    for (const event of frame.screens ?? []) {
      if (!event.replace) continue;
      const screen = this.#screens.get(event.id);
      need(screen, 'BENCH_STATE', '场景引用未声明的屏幕', event.id);
      screen.generation += 1;
      screen.pending = [];
      screen.active = blankDisplay();
      entries.find(entry => entry.id === event.id).replaced = true;
    }

    const events = new Map();
    if (this.#declared) {
      for (const event of frame.screens ?? []) events.set(event.id, event);
    } else {
      events.set(this.#primary().id, { id: this.#primary().id, ack: frame.ack });
    }

    const byId = new Map(entries.map(entry => [entry.id, entry]));
    this.#context = {
      frame, image, delivered, bus: [], requested: [], entries, events, byId,
      slotBefore: [...this.#slots],
      memoryBefore: null,
    };
    for (const entry of entries) {
      if (entry.replaced) {
        this.#record({ type: 'screen-replaced', screen: entry.id, generation: entry.generation });
      }
    }
  }

  #record(effect) {
    const context = this.#context;
    need(context, 'BENCH_STATE', '固件帧未启动');
    need(context.bus.length < MAX_ACTIVITY, 'FIRMWARE_ACTIVITY', '单帧宿主访问超出限制');
    context.bus.push(effect);
  }

  #read(port) {
    const bulletin = this.#radio ? this.#bulletin : undefined;
    const primary = this.#primary();
    let value;
    switch (port) {
      case PORT.network: value = Number(this.#radio); break;
      case PORT.revision: value = bulletin?.revision ?? 0; break;
      case PORT.bulletin: value = bulletin?.status ?? 0; break;
      case PORT.lease: value = bulletin?.expires ?? 0; break;
      case PORT.manual: value = Number(this.#manual); break;
      case PORT.tick: value = this.#context.frame.tick; break;
      case PORT.active: value = primary.active.status; break;
      case PORT.ack: value = Number(primary.active.request !== null); break;
      default: throw new BenchError('FIRMWARE_PORT', '固件读取未知端口', port);
    }
    this.#record({ type: 'read', port, value });
    return value;
  }

  #send(status, revision) {
    need(validStatus(status), 'FIRMWARE_STATUS', '输出状态未定义', status);
    need(revision >= 0 && revision <= MAX_REVISION, 'FIRMWARE_REVISION', '输出通知版号不合规', revision);
    for (const screen of this.#screens.values()) {
      need(screen.pending.length < MAX_PENDING, 'FIRMWARE_QUEUE', '显示请求队列已满', screen.id);
    }
    const request = this.#requestId + 1;
    const tick = this.#context.frame.tick;
    this.#record({ type: 'send', request, status, revision, epoch: this.#epoch, tick });
    this.#requestId = request;
    this.#context.requested.push({ request, status, revision });
    for (const screen of this.#screens.values()) {
      const item = { request, status, revision, epoch: this.#epoch, tick, generation: screen.generation };
      screen.pending.push(item);
      this.#context.byId.get(screen.id).requests.push(item);
    }
    return request;
  }

  #fetch(slot) {
    checkSlot(slot);
    const value = this.#slots[slot];
    this.#record({ type: 'fetch', slot, value });
    return value;
  }

  #save(slot, value) {
    checkSlot(slot);
    const accepted = this.#context.frame.flash === 'writable';
    this.#record({ type: 'save', slot, value, accepted });
    if (accepted) this.#slots[slot] = value;
    return Number(accepted);
  }

  sample(offset, length, tag, memory) {
    const { image, frame } = this.#context;
    const start = image.window.offset;
    const end = start + image.window.length;
    need(Number.isInteger(offset) && offset >= start && length >= 1 && offset + length <= end,
      'FIRMWARE_WINDOW', '固件采样超出声明观察区间', offset);
    const panelMemory = memory();
    need(panelMemory instanceof WebAssembly.Memory && offset + length <= panelMemory.buffer.byteLength,
      'FIRMWARE_MEMORY', '固件不存在完整的可读观察区间');
    const value = frame.observe ? Buffer.from(new Uint8Array(panelMemory.buffer, offset, length)).toString('hex') : null;
    this.#record({ type: 'mark', offset, length, tag, bytes: value });
    return Number(frame.observe);
  }

  imports(memory) {
    return {
      panel: {
        read: port => this.#read(port),
        send: (status, revision) => this.#send(status, revision),
        fetch: slot => this.#fetch(slot),
        save: (slot, value) => this.#save(slot, value),
        mark: (offset, length, tag) => this.sample(offset, length, tag, memory),
      },
    };
  }

  #settle(entry) {
    const screen = this.#screens.get(entry.id);
    const event = this.#context.events.get(entry.id);
    if (!event) return { kind: 'none' };
    const ack = event.ack ?? 'current';
    if (ack === 'none') return { kind: 'none' };
    // Receipts that name a request from before this frame cannot be satisfied from requests
    // issued to the replacement device; they belong to the removed unit.
    const priorQueue = ack === 'previous' || event.late;
    if (priorQueue) {
      if (entry.replaced) return { kind: 'late-old-device', generation: screen.generation };
      const pool = screen.pending.filter(item => entry.previous.includes(item.request));
      if (pool.length === 0) {
        // After a replacement, an in-transit receipt with nothing to answer on this unit
        // is evidence for the removed device only, never for the new screen.
        if (event.late && screen.generation > 0) {
          return { kind: 'late-old-device', generation: screen.generation };
        }
        return { kind: event.late ? 'late-empty' : 'empty' };
      }
      const item = ack === 'previous' ? pool[0] : pool[pool.length - 1];
      if (event.late && item.generation < screen.generation) {
        return { kind: 'late-old-device', generation: screen.generation };
      }
      return this.#apply(screen, item, ack, event.late);
    }
    if (screen.pending.length === 0) return { kind: 'empty' };
    return this.#apply(screen, screen.pending[screen.pending.length - 1], ack, false);
  }

  #apply(screen, item, ack, late) {
    screen.pending.splice(screen.pending.indexOf(item), 1);
    if (ack === 'rejected') return { kind: 'rejected', request: item.request };
    if (screen.active.request !== null && item.request < screen.active.request) {
      return { kind: 'stale', request: item.request };
    }
    screen.active = { request: item.request, status: item.status, revision: item.revision };
    if (ack === 'current') {
      screen.pending = screen.pending.filter(pending => pending.request > item.request);
    }
    return { kind: late ? 'late-applied' : 'applied', request: item.request };
  }

  snapshot(memory) {
    if (!this.#context.frame.observe) return null;
    const { offset, length } = this.#context.image.window;
    const data = Buffer.from(new Uint8Array(memory.buffer, offset, length));
    return { offset, bytes: data.toString('hex'), sha256: digest(data) };
  }

  before(memory) {
    this.#context.memoryBefore = this.snapshot(memory);
  }

  finish(memory, fault = null) {
    const context = this.#context;
    for (const entry of context.entries) {
      const screen = this.#screens.get(entry.id);
      entry.acknowledged = fault ? { kind: 'unobserved' } : this.#settle(entry);
      entry.displayAfter = { ...screen.active };
      entry.pending = screen.pending.map(item => item.request);
      entry.pendingItems = screen.pending.map(item => ({ ...item }));
      entry.generation = screen.generation;
      entry.requests = entry.requests.map(({ request, status, revision, epoch, tick }) =>
        ({ request, status, revision, epoch, tick }));
    }
    const primary = context.entries[0];
    const row = {
      tick: context.frame.tick,
      epoch: this.#epoch,
      radio: this.#radio,
      delivered: context.delivered,
      manual: this.#manual,
      reboot: !!context.frame.reboot,
      screens: context.entries,
      screenBefore: primary.displayBefore,
      screenAfter: primary.displayAfter,
      acknowledgement: primary.acknowledged,
      pending: primary.pending,
      requests: primary.requests,
      bus: context.bus,
      slots: { before: context.slotBefore, after: [...this.#slots], writable: context.frame.flash === 'writable' },
      memory: { before: context.memoryBefore, after: memory ? this.snapshot(memory) : null },
      fault,
    };
    this.#context = undefined;
    return row;
  }
}
