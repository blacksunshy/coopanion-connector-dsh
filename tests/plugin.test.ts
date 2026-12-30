/**
 * The plugin as DSH loads it: the `apply` surface, the message a person's line becomes, and the
 * rule that only the owning conversation hears it.
 *
 * The context is a fake with the four verbs this plugin uses, and the Host's `webServer` is a real
 * loopback listener, so the socket and the greeting are the ones that will run in DSH.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import plugin, { buildUserMessage, messageText } from '../src/plugin.ts';
import { PET_PATH, PROTOCOL_VERSION } from '../src/pet-hub.ts';

/** The id shape a message must carry: a stored session refuses one without it. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The id of a message, or an empty string when it has none, so a missing id fails the match. */
const idOf = (message: unknown): string => (message as { id?: string }).id ?? '';

const running: Array<{ http: Server; wss: WebSocketServer; socket?: WebSocket }> = [];

afterEach(async () => {
  for (const entry of running.splice(0)) {
    entry.socket?.close();
    entry.wss.close();
    await new Promise<void>((done) => entry.http.close(() => done()));
  }
});

/** A DSH-like context: only the verbs this plugin reaches for. */
function fakeContext(services: Record<string, unknown> = {}): {
  ctx: unknown;
  upgrade: (path: string) => (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
  /** Every upgrade route as it was handed to the Host, so its admission rule is observable. */
  upgradeRoutes: Array<{ path: string; auth?: unknown }>;
  /** Every ordinary route as it was handed to the Host, in registration order. */
  routes: Array<{ kind: string; path: string; auth?: unknown }>;
  agents: Map<string, { session: { id: string; cwd?: string; parent?: unknown }; followup(message: unknown): void; injected: unknown[] }>;
  listeners: Map<string, Array<(...args: unknown[]) => void>>;
} {
  const upgrades = new Map<string, (req: IncomingMessage, socket: Duplex, head: Buffer) => void>();
  const upgradeRoutes: Array<{ path: string; auth?: unknown }> = [];
  const routes: Array<{ kind: string; path: string; auth?: unknown }> = [];
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const agents = new Map<string, { session: { id: string; cwd?: string; parent?: unknown }; followup(message: unknown): void; injected: unknown[] }>();
  const ctx = {
    inject(names: string[], callback: (scoped: unknown) => void) {
      const scoped = {
        webServer: {
          registerUpgrade(route: { path: string; handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void; auth?: unknown }) {
            upgradeRoutes.push(route);
            upgrades.set(route.path, route.handler);
            return () => upgrades.delete(route.path);
          },
          register(route: { kind: string; path: string; auth?: unknown }) {
            routes.push(route);
            return () => {
              routes.splice(routes.indexOf(route), 1);
            };
          },
        },
        effect(callback: () => void | (() => void)) {
          callback();
        },
        get(name: string) {
          return services[name];
        },
      };
      callback(scoped);
    },
    effect(callback: () => void | (() => void)) {
      callback();
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      listeners.set(event, [...listeners.get(event) ?? [], listener]);
      return () => {};
    },
    get(name: string) {
      return services[name];
    },
    emit(event: string, ...args: unknown[]) {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
  };
  return { ctx, upgrade: (path) => upgrades.get(path)!, upgradeRoutes, routes, agents, listeners };
}

/** Loads the plugin against a fake context and a real socket. */
async function loaded(services: Record<string, unknown> = {}): Promise<{
  emit: (event: string, ...args: unknown[]) => void;
  listeners: Map<string, Array<(...args: unknown[]) => void>>;
  agents: ReturnType<typeof fakeContext>['agents'];
  upgradeRoutes: ReturnType<typeof fakeContext>['upgradeRoutes'];
  routes: ReturnType<typeof fakeContext>['routes'];
  connect: () => Promise<{ socket: WebSocket; frames: Array<Record<string, unknown>>; send: (frame: unknown) => void }>;
}> {
  const { ctx, upgrade, agents, listeners, upgradeRoutes, routes } = fakeContext(services);
  (plugin as { apply(ctx: unknown): void }).apply(ctx);
  const handler = upgrade(PET_PATH);
  expect(handler).toBeTypeOf('function');
  const wss = new WebSocketServer({ noServer: true });
  const http = createServer();
  http.on('upgrade', handler);
  await new Promise<void>((done) => http.listen(0, '127.0.0.1', () => done()));
  const { port } = http.address() as AddressInfo;
  running.push({ http, wss });
  return {
    emit: (ctx as { emit(event: string, ...args: unknown[]): void }).emit,
    listeners,
    agents,
    upgradeRoutes,
    routes,
    connect: async () => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}${PET_PATH}`);
      const frames: Array<Record<string, unknown>> = [];
      socket.on('message', (data) => frames.push(JSON.parse(data.toString()) as Record<string, unknown>));
      await new Promise<void>((done, fail) => {
        socket.once('open', () => done());
        socket.once('error', fail);
      });
      running.at(-1)!.socket = socket;
      return {
        socket,
        frames,
        send: (frame: unknown) => socket.send(JSON.stringify(frame)),
      };
    },
  };
}

/** Waits until `check` holds, or fails the test. */
async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error('condition never held');
}

/** A promise plus its settlement functions, for a desktop answerer the test controls. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** One live agent as the plugin sees it. */
function agentOf(id: string, parent?: unknown): { session: { id: string; cwd: string; parent?: unknown }; followup(message: unknown): void; injected: unknown[] } {
  const injected: unknown[] = [];
  return { session: { id, cwd: `/w/${id}`, ...(parent ? { parent } : {}) }, followup: (message) => injected.push(message), injected };
}

describe('the plugin as DSH loads it', () => {
  it('mounts its socket path', async () => {
    const { emit, connect } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    const { socket, frames } = await connect();
    socket.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' }));
    await until(() => frames.length > 0);
    expect(frames[0]).toMatchObject({ t: 'ready', v: PROTOCOL_VERSION, session: 'session-1' });
  });

  it('accepts a pet before any conversation is open, then sends ready when one appears', async () => {
    const { emit, connect } = await loaded();
    const { socket, frames, send } = await connect();
    // Socket opens (HTTP 101) — old behaviour was a 503 refusal here.
    expect(socket.readyState).toBe(WebSocket.OPEN);
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    // No `ready` yet (no agent/created event fired) — but the menu may arrive: a pet that cannot be
    // bound yet is exactly the reader that needs to know what exists. On this Host it is empty.
    await new Promise<void>((done) => setTimeout(done, 200));
    expect(frames.filter((frame) => frame.t === 'ready')).toEqual([]);
    expect(frames.filter((frame) => frame.t === 'session-list')).toEqual([
      expect.objectContaining({ t: 'session-list', sessions: [] }),
    ]);
    // Now a conversation appears — plugin should fire notifyBound internally.
    emit('agent/created', { agent: agentOf('session-1') });
    await until(() => frames.some((frame) => frame.t === 'ready'));
    // The menu may precede it (a waiting pet is told what exists), so find the `ready` rather than
    // assuming it is the very first frame on the wire.
    expect(frames.find((frame) => frame.t === 'ready')).toMatchObject({ t: 'ready', v: PROTOCOL_VERSION, session: 'session-1' });
  });
});

describe('a prompt the pet can answer (discussion #19, issue #28)', () => {
  /** The `approval/request` listener the plugin registered, as DSH would call it. */
  type Waterfall = (request: unknown, next: () => Promise<unknown>) => Promise<unknown>;
  const waterfall = (listeners: Map<string, Array<(...args: unknown[]) => void>>, event: string): Waterfall => {
    const listener = listeners.get(event)?.[0] as Waterfall | undefined;
    expect(listener).toBeTypeOf('function');
    return listener!;
  };

  it('is offered to a pet that declared answers, and the pet\'s decision is returned', async () => {
    const { emit, connect, listeners } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo', caps: ['answers'] });
    await until(() => frames.some((frame) => frame.t === 'ready'));

    const desktop = deferred<unknown>();
    const next = vi.fn(() => desktop.promise);
    const pending = waterfall(listeners, 'approval/request')(
      { agent: { session: { id: 'session-1' } }, toolName: 'shell', reason: 'writes a file' },
      next,
    );
    await until(() => frames.some((frame) => frame.t === 'request'));
    expect(next).toHaveBeenCalledTimes(1);
    const request = frames.find((frame) => frame.t === 'request')!;
    expect(request).toMatchObject({ kind: 'approval', tool: 'shell', reason: 'writes a file' });

    send({ t: 'answer', id: request.id, decision: 'allowed-once' });
    expect(await pending).toBe('allowed-once');
    await until(() => frames.some((frame) => frame.t === 'request-end' && frame.outcome === 'answered'));
    desktop.resolve('unavailable');
  });

  it('is left to the desktop when the pet never declared answers', async () => {
    const { emit, connect, listeners } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'old-pet' });
    await until(() => frames.some((frame) => frame.t === 'ready'));

    const answer = await waterfall(listeners, 'approval/request')(
      { agent: { session: { id: 'session-1' } }, toolName: 'shell', reason: 'writes a file' },
      async () => 'desktop-decided',
    );
    expect(answer).toBe('desktop-decided');
    expect(frames.some((frame) => frame.t === 'request')).toBe(false);
  });

  it('carries the option labels of a question, so the pet picks what the person saw', async () => {
    const { emit, connect, listeners } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo', caps: ['answers'] });
    await until(() => frames.some((frame) => frame.t === 'ready'));

    const desktop = deferred<unknown>();
    const pending = waterfall(listeners, 'user-questions/request')(
      {
        agent: { session: { id: 'session-1' } },
        questions: [{ id: 'q1', question: '用哪个方案？', options: [{ label: '甲' }, { label: '乙' }] }],
      },
      () => desktop.promise,
    );
    await until(() => frames.some((frame) => frame.t === 'request'));
    const request = frames.find((frame) => frame.t === 'request')!;
    expect(request).toMatchObject({ kind: 'question', questions: [{ id: 'q1', options: [{ label: '甲' }, { label: '乙' }] }] });

    send({ t: 'answer', id: request.id, answers: [{ id: 'q1', selected: ['乙'] }] });
    expect(await pending).toEqual({ answers: [{ id: 'q1', selected: ['乙'] }] });
    desktop.resolve({ answers: [] });
  });

  it('shows the desktop card immediately and withdraws it when the pet answers first', async () => {
    const { emit, connect, listeners } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo', caps: ['answers'] });
    await until(() => frames.some((frame) => frame.t === 'ready'));

    const original = new AbortController();
    const request = {
      agent: { session: { id: 'session-1' } },
      toolName: 'pwsh',
      reason: 'writes a file',
      signal: original.signal,
    };
    let downstreamSignal: AbortSignal | undefined;
    const desktop = deferred<unknown>();
    const next = vi.fn(() => {
      downstreamSignal = request.signal;
      return desktop.promise;
    });
    const pending = waterfall(listeners, 'approval/request')(request, next);

    // The desktop answerer is invoked immediately — the card is not blocked behind the pet.
    expect(next).toHaveBeenCalledTimes(1);
    expect(downstreamSignal).toBeDefined();
    expect(downstreamSignal).not.toBe(original.signal);
    await until(() => frames.some((frame) => frame.t === 'request'));

    const petRequest = frames.find((frame) => frame.t === 'request')!;
    send({ t: 'answer', id: petRequest.id, decision: 'allowed-once' });
    expect(await pending).toBe('allowed-once');
    // The derived signal is aborted so the gateway cancels the client card; the tool's own
    // signal is untouched.
    expect(downstreamSignal!.aborted).toBe(true);
    expect(original.signal.aborted).toBe(false);
    await until(() => frames.some((frame) => frame.t === 'request-end' && frame.outcome === 'answered'));

    // A desktop answer arriving late must not change the result.
    desktop.resolve('rejected');
    expect(await pending).toBe('allowed-once');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('returns the desktop answer and withdraws the pet request when the desktop answers first', async () => {
    const { emit, connect, listeners } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo', caps: ['answers'] });
    await until(() => frames.some((frame) => frame.t === 'ready'));

    const desktop = deferred<unknown>();
    const next = vi.fn(() => desktop.promise);
    const pending = waterfall(listeners, 'approval/request')(
      { agent: { session: { id: 'session-1' } }, toolName: 'pwsh', reason: 'writes a file' },
      next,
    );
    await until(() => frames.some((frame) => frame.t === 'request'));
    const petRequest = frames.find((frame) => frame.t === 'request')!;

    desktop.resolve('rejected');
    expect(await pending).toBe('rejected');
    await until(() => frames.some((frame) => frame.t === 'request-end'
      && frame.id === petRequest.id && frame.outcome === 'cancelled'));

    // A late answer from the pet is noise: the pending request is gone.
    send({ t: 'answer', id: petRequest.id, decision: 'allowed-once' });
    await new Promise<void>((done) => setTimeout(done, 60));
    expect(await pending).toBe('rejected');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('keeps waiting for the pet when the desktop has no answerer', async () => {
    const { emit, connect, listeners } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo', caps: ['answers'] });
    await until(() => frames.some((frame) => frame.t === 'ready'));

    const pending = waterfall(listeners, 'approval/request')(
      { agent: { session: { id: 'session-1' } }, toolName: 'pwsh', reason: 'writes a file' },
      async () => 'unavailable',
    );
    await until(() => frames.some((frame) => frame.t === 'request'));
    const petRequest = frames.find((frame) => frame.t === 'request')!;
    send({ t: 'answer', id: petRequest.id, decision: 'rejected' });
    expect(await pending).toBe('rejected');
  });

  it('falls back to serial when COOPANION_ASK_MODE=serial', async () => {
    vi.stubEnv('COOPANION_ASK_MODE', 'serial');
    try {
      const { emit, connect, listeners } = await loaded();
      emit('agent/created', { agent: agentOf('session-1') });
      const { frames, send } = await connect();
      send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo', caps: ['answers'] });
      await until(() => frames.some((frame) => frame.t === 'ready'));

      const next = vi.fn(async () => 'desktop-decided');
      const pending = waterfall(listeners, 'approval/request')(
        { agent: { session: { id: 'session-1' } }, toolName: 'pwsh', reason: 'writes a file' },
        next,
      );
      await until(() => frames.some((frame) => frame.t === 'request'));
      // Serial: the desktop is not offered the prompt while the pet holds it.
      expect(next).not.toHaveBeenCalled();
      const petRequest = frames.find((frame) => frame.t === 'request')!;
      send({ t: 'answer', id: petRequest.id, decision: 'allowed-once' });
      expect(await pending).toBe('allowed-once');
      expect(next).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('falls back to serial when the request signal cannot be replaced', async () => {
    const { emit, connect, listeners } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo', caps: ['answers'] });
    await until(() => frames.some((frame) => frame.t === 'ready'));

    const request = Object.freeze({
      agent: { session: { id: 'session-1' } },
      toolName: 'pwsh',
      reason: 'writes a file',
      signal: new AbortController().signal,
    });
    const next = vi.fn(async () => 'desktop-decided');
    const pending = waterfall(listeners, 'approval/request')(request, next);
    await until(() => frames.some((frame) => frame.t === 'request'));
    expect(next).not.toHaveBeenCalled();
    const petRequest = frames.find((frame) => frame.t === 'request')!;
    send({ t: 'answer', id: petRequest.id, decision: 'allowed-once' });
    expect(await pending).toBe('allowed-once');
    expect(next).not.toHaveBeenCalled();
  });

  it('offers a question to the desktop and the pet in parallel, and the pet can win', async () => {
    const { emit, connect, listeners } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo', caps: ['answers'] });
    await until(() => frames.some((frame) => frame.t === 'ready'));

    const request = {
      agent: { session: { id: 'session-1' } },
      questions: [{ id: 'q1', question: '用哪个方案？', options: [{ label: '甲' }, { label: '乙' }] }],
      signal: new AbortController().signal,
    };
    let downstreamSignal: AbortSignal | undefined;
    const desktop = deferred<unknown>();
    const next = vi.fn(() => {
      downstreamSignal = request.signal;
      return desktop.promise;
    });
    const pending = waterfall(listeners, 'user-questions/request')(request, next);
    expect(next).toHaveBeenCalledTimes(1);
    await until(() => frames.some((frame) => frame.t === 'request'));
    const petRequest = frames.find((frame) => frame.t === 'request')!;
    send({ t: 'answer', id: petRequest.id, answers: [{ id: 'q1', selected: ['乙'] }] });
    expect(await pending).toEqual({ answers: [{ id: 'q1', selected: ['乙'] }] });
    expect(downstreamSignal!.aborted).toBe(true);
    desktop.resolve({ answers: [] });
  });

  it('lets the desktop answer a question first and withdraws the pet request', async () => {
    const { emit, connect, listeners } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo', caps: ['answers'] });
    await until(() => frames.some((frame) => frame.t === 'ready'));

    const desktop = deferred<unknown>();
    const pending = waterfall(listeners, 'user-questions/request')(
      {
        agent: { session: { id: 'session-1' } },
        questions: [{ id: 'q1', question: '用哪个方案？', options: [{ label: '甲' }, { label: '乙' }] }],
      },
      () => desktop.promise,
    );
    await until(() => frames.some((frame) => frame.t === 'request'));
    const petRequest = frames.find((frame) => frame.t === 'request')!;
    desktop.resolve({ answers: [{ id: 'q1', selected: ['甲'] }] });
    expect(await pending).toEqual({ answers: [{ id: 'q1', selected: ['甲'] }] });
    await until(() => frames.some((frame) => frame.t === 'request-end'
      && frame.id === petRequest.id && frame.outcome === 'cancelled'));
  });

  it('expires only the pet prompt at the TTL and keeps waiting for the desktop answer', async () => {
    vi.stubEnv('COOPANION_ASK_TTL_MS', '15000');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const waitImmediate = async (check: () => boolean): Promise<void> => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if (check()) return;
        await new Promise<void>((done) => setImmediate(done));
      }
      throw new Error('condition never held');
    };
    try {
      const { emit, connect, listeners } = await loaded();
      emit('agent/created', { agent: agentOf('session-1') });
      const { frames, send } = await connect();
      send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo', caps: ['answers'] });
      await waitImmediate(() => frames.some((frame) => frame.t === 'ready'));

      const desktop = deferred<unknown>();
      const pending = waterfall(listeners, 'approval/request')(
        { agent: { session: { id: 'session-1' } }, toolName: 'pwsh', reason: 'writes a file' },
        () => desktop.promise,
      );
      await waitImmediate(() => frames.some((frame) => frame.t === 'request'));
      const petRequest = frames.find((frame) => frame.t === 'request')!;

      await vi.advanceTimersByTimeAsync(15_000);
      await waitImmediate(() => frames.some((frame) => frame.t === 'request-end'
        && frame.id === petRequest.id && frame.outcome === 'expired'));

      // The desktop card is still answerable after the pet prompt expired.
      desktop.resolve('allowed-once');
      expect(await pending).toBe('allowed-once');
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it('closes the pet prompt on disconnect while the desktop answer still settles the request', async () => {
    const { emit, connect, listeners } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    const { socket, frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo', caps: ['answers'] });
    await until(() => frames.some((frame) => frame.t === 'ready'));

    const desktop = deferred<unknown>();
    const pending = waterfall(listeners, 'approval/request')(
      { agent: { session: { id: 'session-1' } }, toolName: 'pwsh', reason: 'writes a file' },
      () => desktop.promise,
    );
    await until(() => frames.some((frame) => frame.t === 'request'));
    socket.close();
    await new Promise<void>((done) => setTimeout(done, 60));
    desktop.resolve('allowed-once');
    expect(await pending).toBe('allowed-once');
  });
});

describe('auto-follow: the host tracks where the person speaks', () => {
  it('moves the owner when the person speaks in another session (default)', async () => {
    // AgentRegistry.add() makes the newest non-subagent the owner on insert, so emit b first:
    // add(b) → owner=b, add(a) → owner=a. Now b is the older sibling and a the owner.
    const { emit, connect } = await loaded();
    emit('agent/created', { agent: agentOf('session-b') });
    emit('agent/created', { agent: agentOf('session-a') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.some((frame) => frame.t === 'ready'));
    expect(frames.find((frame) => frame.t === 'ready')).toMatchObject({ t: 'ready', session: 'session-a' });

    // The person speaks in session-b: auto-follow moves the owner there.
    emit('session/event', { id: 'session-b' }, { type: 'user/message', data: { message: '继续' } });
    await until(() => frames.filter((frame) => frame.t === 'ready').length >= 2);
    const ready2 = frames.filter((frame) => frame.t === 'ready')[1];
    expect(ready2).toMatchObject({ t: 'ready', session: 'session-b' });
  });

  it('stays put when AUTO_FOLLOW=0 even if the person moves', async () => {
    vi.stubEnv('AUTO_FOLLOW', '0');
    try {
      const { emit, connect } = await loaded();
      emit('agent/created', { agent: agentOf('session-b') });
      emit('agent/created', { agent: agentOf('session-a') });
      const { frames, send } = await connect();
      send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
      await until(() => frames.some((frame) => frame.t === 'ready'));
      expect(frames.find((frame) => frame.t === 'ready')).toMatchObject({ t: 'ready', session: 'session-a' });

      emit('session/event', { id: 'session-b' }, { type: 'user/message', data: { message: '继续' } });
      await new Promise<void>((done) => setTimeout(done, 120));
      const readyFrames = frames.filter((frame) => frame.t === 'ready');
      expect(readyFrames).toHaveLength(1);
      expect(readyFrames[0]).toMatchObject({ t: 'ready', session: 'session-a' });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('a Host whose context guards its services (issue #9)', () => {
  it('survives apply() when reading a service property without inject throws, as cordis does', () => {
    // cordis turns `ctx.webServer` into a throwing accessor until the service is injected; a plain
    // `Boolean(root.webServer)` in apply() then killed the whole plugin before any route mounted.
    const ctx: Record<string, unknown> = {
      inject() { /* the missing webServer never arrives, so cordis never runs the callback */ },
      effect(callback: () => void | (() => void)) { callback(); },
      on() { return () => {}; },
      get() { return undefined; },
    };
    Object.defineProperty(ctx, 'webServer', {
      get() { throw new Error('cannot get property "webServer" without inject'); },
    });
    expect(() => (plugin as { apply(ctx: unknown): void }).apply(ctx)).not.toThrow();
  });
});

describe('the upgrade route on a Host that stores copies (issue #8)', () => {
  it('is not re-claimed on every heal tick when the stored row is a copy', async () => {
    // Desktop DSH stores `{ ...route, handler: wrapped }`, so an identity comparison saying "not
    // mine" re-claimed the route every 5s — two warn lines each tick, ~35k lines a day.
    const rows = new Map<string, unknown>();
    const claimed: string[] = [];
    const ctx = {
      inject(_names: string[], callback: (scoped: unknown) => void) {
        callback({
          webServer: {
            registerUpgrade(route: { path: string; handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void }) {
              claimed.push(route.path);
              const wrapped = (req: IncomingMessage, socket: Duplex, head: Buffer): void => route.handler(req, socket, head);
              rows.set(route.path, { ...route, handler: wrapped });
              return () => rows.delete(route.path);
            },
            register() { return () => {}; },
          },
          effect(callback: () => void | (() => void)) { callback(); },
          get() { return undefined; },
        });
      },
      effect(callback: () => void | (() => void)) { callback(); },
      on() { return () => {}; },
      get() { return undefined; },
    };
    (plugin as { apply(ctx: unknown): void }).apply(ctx);
    expect(claimed).toEqual([PET_PATH]);
    // One heal tick is 5s; a copied row must still read as ours or this turns into every tick.
    await new Promise((done) => setTimeout(done, 5_400));
    expect(claimed).toEqual([PET_PATH]);
  }, 7_000);
});

describe('a hot reload hands the Host its routes back (duplicate exact route)', () => {
  it('releases every route and upgrade before the next apply registers them again', () => {
    // A desktop reload — an update, a disable/enable, a crash-recovery restart — starts the next
    // activation while the Host still holds the previous one's rows. The route table is global and
    // `register()` throws on a duplicate `(kind, path)`, so an activation that keeps no disposers
    // makes the reload die on the first path it re-adds: `/coopanion/update` was where it happened,
    // and the pet was left without its socket.
    const routes = new Map<string, unknown>();
    const scopedEffects: Array<() => void> = [];
    const context = (): Record<string, unknown> => ({
      inject(_names: string[], callback: (scoped: unknown) => void) {
        callback({
          webServer: {
            register(route: { kind: string; path: string }) {
              const key = `${route.kind}:${route.path}`;
              if (routes.has(key)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
              routes.set(key, route);
              return () => { routes.delete(key); };
            },
            registerUpgrade(route: { path: string }) {
              const key = `upgrade:${route.path}`;
              if (routes.has(key)) throw new Error(`webserver: duplicate upgrade route "${route.path}"`);
              routes.set(key, route);
              return () => { routes.delete(key); };
            },
          },
          effect(callback: () => void | (() => void)) {
            const cleanup = callback();
            if (typeof cleanup === 'function') scopedEffects.push(cleanup);
          },
          get() { return undefined; },
        });
      },
      effect(callback: () => void | (() => void)) { callback(); },
      on() { return () => {}; },
      get() { return undefined; },
    });

    (plugin as { apply(ctx: unknown): void }).apply(context());
    const registered = [...routes.keys()].sort();
    expect(registered).toContain('exact:/coopanion/update');
    expect(registered).toContain(`upgrade:${PET_PATH}`);

    // What cordis does when the activation ends — the step that used to leave every route behind.
    for (const cleanup of scopedEffects.splice(0)) cleanup();
    expect([...routes.keys()]).toEqual([]);

    // The next activation must find every path free, and mount the same set again.
    (plugin as { apply(ctx: unknown): void }).apply(context());
    expect([...routes.keys()].sort()).toEqual(registered);
  });
});

describe('a conversation the pet asks DSH to start', () => {
  it('is created in the owning Workspace and handed to the pet', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const { emit, connect } = await loaded({
      // DSH's own sequence: the Session Controller publishes the Agent while creating it, which is
      // what lifts this bridge's owner; the plugin's answer only says which session it was.
      sessionController: {
        commands: {
          create: async (request: Record<string, unknown>) => {
            requests.push(request);
            emit('agent/created', { agent: agentOf('session-new') });
            return { sessionId: 'session-new' };
          },
        },
      },
      workspaceRegistry: {
        list: () => [{ id: 'ws-1', path: '/w/session-1', sessionIds: ['session-1'] }],
      },
    });
    emit('agent/created', { agent: agentOf('session-1') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.length > 0);
    send({ t: 'new', id: 'n1' });
    await until(() => frames.some((frame) => frame.t === 'created'));
    expect(requests).toEqual([{ workspaceId: 'ws-1' }]);
    expect(frames.filter((frame) => frame.t === 'created')).toEqual([
      { t: 'created', id: 'n1', session: 'session-new', workspace: '/w/session-1' },
    ]);
    // The pet is told it is bound to the new conversation, not only that it was created.
    expect(frames.filter((frame) => frame.t === 'ready').map((frame) => frame.session)).toEqual(['session-1', 'session-new']);
  });

  it('lands in the workspace the pet names, not the owner\'s', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const { emit, connect } = await loaded({
      sessionController: {
        commands: {
          create: async (request: Record<string, unknown>) => {
            requests.push(request);
            emit('agent/created', { agent: agentOf('session-b') });
            return { sessionId: 'session-b' };
          },
        },
      },
      workspaceRegistry: {
        list: () => [
          { id: 'ws-a', path: '/w/a', sessionIds: ['session-a'] },
          { id: 'ws-b', path: '/w/b', sessionIds: [] },
        ],
      },
    });
    emit('agent/created', { agent: agentOf('session-a') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.length > 0);
    send({ t: 'new', id: 'n2', workspace: '/w/b' });
    await until(() => frames.some((frame) => frame.t === 'created'));
    expect(requests).toEqual([{ workspaceId: 'ws-b' }]);
    expect(frames.filter((frame) => frame.t === 'created')).toEqual([
      { t: 'created', id: 'n2', session: 'session-b', workspace: '/w/b' },
    ]);
  });

  it('lists the workspaces a new conversation may target', async () => {
    const { emit, connect } = await loaded({
      workspaceRegistry: {
        list: () => [
          { id: 'ws-a', path: '/w/session-1', sessionIds: ['session-1'] },
          { id: 'ws-b', path: '/w/b', sessionIds: [] },
        ],
      },
    });
    emit('agent/created', { agent: agentOf('session-1') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.length > 0);
    send({ t: 'list-workspaces' });
    await until(() => frames.some((frame) => frame.t === 'workspace-list'));
    expect(frames.find((frame) => frame.t === 'workspace-list')).toEqual({
      t: 'workspace-list',
      workspaces: [
        { id: 'ws-a', path: '/w/session-1', sessions: 1, owner: true },
        { id: 'ws-b', path: '/w/b', sessions: 0, owner: false },
      ],
    });
  });

  it('still names the session when the Workspace attach failed after creation', async () => {
    const { emit, connect } = await loaded({
      sessionController: {
        commands: {
          // DSH publishes the Session first and attaches it to a Workspace afterwards; a failed
          // attach leaves a live conversation and a thrown error.
          create: async () => {
            emit('agent/created', { agent: agentOf('session-orphan') });
            throw new Error('session "session-orphan" was created but could not attach to workspace "ws-1"');
          },
        },
      },
      workspaceRegistry: { list: () => [{ id: 'ws-1', path: '/w/session-1', sessionIds: ['session-1'] }] },
    });
    emit('agent/created', { agent: agentOf('session-1') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.length > 0);
    send({ t: 'new', id: 'n3' });
    await until(() => frames.some((frame) => frame.t === 'created' || frame.t === 'refused'));
    expect(frames.find((frame) => frame.t === 'created' || frame.t === 'refused')).toEqual({
      t: 'created',
      id: 'n3',
      session: 'session-orphan',
    });
  });

  it('refuses with a reason a Host without a Session Controller can be read from', async () => {
    const { emit, connect } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.length > 0);
    send({ t: 'new', id: 'n2' });
    await until(() => frames.some((frame) => frame.t === 'refused'));
    expect(frames.find((frame) => frame.t === 'refused')).toMatchObject({
      t: 'refused',
      id: 'n2',
      reason: 'this DSH build has no session controller, so the pet cannot create a conversation',
    });
  });
});

describe('the context figure a turn-end carries (issue #17)', () => {
  /** An agent whose routed model has a window, so occupancy can be reported. */
  function agentWithWindow(id: string, contextWindow: number): unknown {
    const agent = agentOf(id) as unknown as { session: { id: string; cwd: string; requestContext?(): { contextWindow?: number } } };
    agent.session.requestContext = () => ({ contextWindow });
    return agent;
  }

  /** Runs one turn to its end and returns the frame the pet heard. */
  async function turnEndFrame(emit: (event: string, ...args: unknown[]) => void, connect: Awaited<ReturnType<typeof loaded>>['connect']): Promise<Record<string, unknown>> {
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.length > 0);
    emit('session/event', { id: 'session-1' }, { type: 'turn/end', data: { turn: 1, reason: 'completed' } });
    await until(() => frames.some((frame) => frame.t === 'turn-end'));
    return frames.find((frame) => frame.t === 'turn-end')!;
  }

  it('reports what DSH itself weighs against the window, not the raw transcript', async () => {
    const { emit, connect } = await loaded({
      tokenMeter: {
        measure: () => ({ totalTokens: 1_360_000 }),
        contextPressure: () => ({ projectedTokens: 125_000 }),
      },
    });
    emit('agent/created', { agent: agentWithWindow('session-1', 1_000_000) });
    expect(await turnEndFrame(emit, connect)).toMatchObject({ used: 125_000, size: 1_000_000 });
  });

  it('drops a figure larger than the window instead of reporting a full context', async () => {
    // The transcript the old measurement read was longer than the window it was compared with, so
    // the pet handed over a conversation that was 12.5% full. An impossible figure is not a full
    // one: the frame leaves `used`/`size` out and the pet keeps its turn-count fallback.
    const { emit, connect } = await loaded({
      tokenMeter: { measure: () => ({ totalTokens: 1_360_000 }) },
    });
    emit('agent/created', { agent: agentWithWindow('session-1', 1_000_000) });
    const frame = await turnEndFrame(emit, connect);
    expect(frame).not.toHaveProperty('used');
    expect(frame).not.toHaveProperty('size');
  });
});

describe('sessions the Host opened before this plugin loaded (issue #13)', () => {
  it('registers a session whose agent is only reachable through an async resolveAgent', async () => {
    // 0.2.1-rc.5 exposes `sessionController.agents` as an ApiSessionAgentController: not a Map, not
    // an array, with `resolveAgent(id)` answering a Promise. The synchronous probes all missed it,
    // leaving `rescan-existing { sessionIds: 2, registered: 0 }` and a pet that never connects.
    const resolveAgent = async (id: string): Promise<unknown> => {
      await new Promise((done) => setTimeout(done, 150));
      return id === 'session-1' ? { agent: agentOf(id) } : undefined;
    };
    const { connect } = await loaded({
      sessionController: { agents: { resolveAgent } },
      workspaceRegistry: { list: () => [{ id: 'ws-1', path: '/w/session-1', sessionIds: ['session-1'] }] },
    });
    const { socket, frames } = await connect();
    socket.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' }));
    // No conversation was known when the pet greeted, so this `ready` can only come from the
    // rescan that the greeting started.
    await until(() => frames.some((frame) => frame.t === 'ready'));
    expect(frames.find((frame) => frame.t === 'ready')).toMatchObject({ session: 'session-1' });
  });

  it('accepts an agent returned directly, not wrapped in { agent }', async () => {
    const { connect } = await loaded({
      sessionController: {
        agents: {
          resolveAgent: async (id: string) => (id === 'session-2' ? agentOf(id) : undefined),
        },
      },
      workspaceRegistry: { list: () => [{ id: 'ws-2', path: '/w/session-2', sessionIds: ['session-2'] }] },
    });
    const { socket, frames } = await connect();
    socket.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' }));
    await until(() => frames.some((frame) => frame.t === 'ready'));
    expect(frames.find((frame) => frame.t === 'ready')).toMatchObject({ session: 'session-2' });
  });
});

describe('a question the assistant asks', () => {
  it('becomes a question frame, closed when the answer lands', async () => {
    const { emit, connect } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.some((frame) => frame.t === 'ready'));

    emit('session/event', { id: 'session-1' }, {
      type: 'tool/call',
      data: {
        name: 'ask_user_question',
        callId: 'c1',
        arguments: JSON.stringify({ questions: [{ question: '要用哪个分支？' }] }),
      },
    });
    await until(() => frames.some((frame) => frame.t === 'question'));
    expect(frames.find((frame) => frame.t === 'question')).toEqual({
      t: 'question',
      text: '要用哪个分支？',
      callId: 'c1',
    });

    emit('session/event', { id: 'session-1' }, { type: 'tool/result', data: { toolCallId: 'c1' } });
    await until(() => frames.some((frame) => frame.t === 'question-end'));
    expect(frames.find((frame) => frame.t === 'question-end')).toEqual({ t: 'question-end', callId: 'c1' });
  });

  it('closes an unanswered question when the turn ends', async () => {
    const { emit, connect } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.some((frame) => frame.t === 'ready'));

    emit('session/event', { id: 'session-1' }, {
      type: 'tool/call',
      data: { name: 'ask_user_question', callId: 'c2', arguments: JSON.stringify({ questions: [{ question: '继续吗？' }] }) },
    });
    await until(() => frames.some((frame) => frame.t === 'question'));
    // The person closed the card instead of answering: no `tool/result` will arrive.
    emit('session/event', { id: 'session-1' }, { type: 'turn/end', data: { turn: 1, reason: 'cancelled' } });
    await until(() => frames.some((frame) => frame.t === 'question-end'));
    expect(frames.find((frame) => frame.t === 'question-end')).toEqual({ t: 'question-end', callId: 'c2' });
  });
});

describe('the conversations DSH lists but this process never resumed', () => {
  it('are handed to the pet as names, with the titles DSH keeps for them', async () => {
    // The bug this covers: the sidebar showed sixteen conversations and the bridge offered the two
    // that happened to be resumed, so the pet could not read the name of the one it was meant to
    // speak into. `sessionController.list()` answers every visible Session without resuming one.
    const { connect } = await loaded({
      sessionController: {
        list: async () => ({
          items: [
            { sessionId: 'session-live', cwd: '/w/a', running: true, agentAvailable: true, projections: { values: { title: '正在修的那个' } } },
            { sessionId: 'session-cold', cwd: '/w/a', running: false, agentAvailable: false, projections: { values: { title: '上周那个' } } },
            { sessionId: 'session-child', cwd: '/w/a', parentSessionId: 'session-live', origin: 'subagent' },
          ],
        }),
      },
    });
    const { frames, send } = await connect();
    // No `agent/created` for `session-live`: the Host says it has an Agent, but this test never
    // hands one over, which is exactly the shape that used to make the list two rows long.
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    // No conversation here is reachable yet, so there is no `ready` — but the pet must still learn
    // what exists. A menu delivered only after binding left it blind on exactly this Host.
    await until(() => {
      const list = frames.filter((frame) => frame.t === 'session-list').at(-1);
      return Boolean(list && (list.sessions as Array<{ id: string }>).length === 2);
    });
    const sessions = frames.filter((frame) => frame.t === 'session-list').at(-1)!.sessions as Array<Record<string, unknown>>;
    expect(sessions.map((entry) => entry.id)).toEqual(['session-live', 'session-cold']);
    expect(sessions[1]).toMatchObject({ id: 'session-cold', title: '上周那个', cold: true, owner: false, running: false });
    // The subagent DSH lists under its parent is not a target and must not appear as one.
    expect(sessions.some((entry) => entry.id === 'session-child')).toBe(false);
  });

  it('can be spoken into: the Host attaches an Agent when a listed conversation is named', async () => {
    // Reading a name is not enough — the pet has to be able to *reach* the conversation it read.
    // DSH attaches an Agent on demand; refusing here would leave the sixteenth conversation visible
    // and unreachable, which is a different way of being wrong.
    const opened = agentOf('session-cold');
    const resolveAgent = async (id: string): Promise<unknown> => (id === 'session-cold' ? { agent: opened } : undefined);
    const { connect } = await loaded({
      sessionController: {
        list: async () => ({
          items: [
            { sessionId: 'session-1', cwd: '/w/a', agentAvailable: true },
            { sessionId: 'session-cold', cwd: '/w/a', agentAvailable: false, projections: { values: { title: '上周那个' } } },
          ],
        }),
        agents: { resolveAgent },
      },
    });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.some((frame) => frame.t === 'ready' || frame.t === 'session-list'));
    // `session-1` is the only owner (the cold row never claims ownership), so naming the cold one
    // is a deliberate switch, not a default.
    send({ t: 'say', id: 'c1', text: '接着上周那个说', from: '大肥鱼', session: 'session-cold' });
    await until(() => frames.some((frame) => frame.t === 'accepted' || frame.t === 'refused'));
    const ack = frames.find((frame) => frame.t === 'accepted' || frame.t === 'refused')!;
    expect(ack).toMatchObject({ t: 'accepted', id: 'c1', session: 'session-cold' });
    expect(opened.injected).toHaveLength(1);
  });

  it('can be picked, not just read: choosing one opens it before it becomes the target', async () => {
    // The pet's own menu offers these rows. A row it can read but cannot select is the same lie as
    // a menu that hides half the conversations — so `pick` opens the conversation on demand too.
    const opened = agentOf('session-cold');
    const { connect } = await loaded({
      sessionController: {
        list: async () => ({
          items: [
            { sessionId: 'session-1', cwd: '/w/a', agentAvailable: true },
            { sessionId: 'session-cold', cwd: '/w/a', agentAvailable: false },
          ],
        }),
        agents: { resolveAgent: async (id: string) => (id === 'session-cold' ? { agent: opened } : undefined) },
      },
    });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.some((frame) => frame.t === 'session-list'));
    send({ t: 'pick', session: 'session-cold' });
    await until(() => frames.some((frame) => frame.t === 'picked' || frame.t === 'refused'));
    expect(frames.find((frame) => frame.t === 'picked' || frame.t === 'refused')).toMatchObject({
      t: 'picked',
      session: 'session-cold',
    });
    // And it really is the target now: a later unnamed line lands there, not in the old owner.
    send({ t: 'say', id: 'p1', text: '就在这说', from: '大肥鱼' });
    await until(() => frames.some((frame) => frame.t === 'accepted'));
    expect(opened.injected).toHaveLength(1);
  });

  it('is refused, not silently rerouted, when the Host will not open the named one', async () => {
    const only = agentOf('session-1');
    const { emit, connect } = await loaded({
      sessionController: {
        list: async () => ({
          items: [
            { sessionId: 'session-1', cwd: '/w/a', agentAvailable: true },
            { sessionId: 'session-locked', cwd: '/w/a', agentAvailable: false },
          ],
        }),
        agents: {
          resolveAgent: async (id: string) => (id === 'session-locked' ? { error: { code: 'session/writer-held' } } : undefined),
        },
      },
    });
    emit('agent/created', { agent: only });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.some((frame) => frame.t === 'ready'));
    send({ t: 'say', id: 'c2', text: '在这说', from: '大肥鱼', session: 'session-locked' });
    await until(() => frames.some((frame) => frame.t === 'refused'));
    const refused = frames.find((frame) => frame.t === 'refused')!;
    expect(refused).toMatchObject({ t: 'refused', id: 'c2', code: 'cannot-deliver' });
    // A refusal must not fall back to the owner: that fallback is how a line lands in the wrong one.
    expect(only.injected).toHaveLength(0);
  });
});

describe('a line from the pet', () => {
  it('is submitted to the conversation the pet names, not to a guess', async () => {
    // Two conversations are open. The owner is the newest one — but the pet named the older one,
    // and a name is an instruction: delivering to the owner instead is exactly the misroute this
    // handshake exists to stop.
    const older = agentOf('session-old');
    const newer = agentOf('session-new');
    const { emit, connect } = await loaded();
    emit('agent/created', { agent: older });
    emit('agent/created', { agent: newer });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.some((frame) => frame.t === 'ready'));
    send({ t: 'say', id: 'a1', text: '帮我看下构建', from: '大肥鱼', session: 'session-old' });
    await until(() => frames.some((frame) => frame.t === 'accepted' || frame.t === 'refused'));
    const ack = frames.find((frame) => frame.t === 'accepted' || frame.t === 'refused')!;
    expect(ack).toMatchObject({ t: 'accepted', id: 'a1', session: 'session-old' });
    expect(older.injected).toHaveLength(1);
    expect(newer.injected).toHaveLength(0);
  });

  it('is refused with a readable code when the named conversation is gone', async () => {
    const only = agentOf('session-1');
    const { emit, connect } = await loaded();
    emit('agent/created', { agent: only });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.some((frame) => frame.t === 'ready'));
    send({ t: 'say', id: 'a2', text: '在吗', from: '大肥鱼', session: 'session-gone' });
    await until(() => frames.some((frame) => frame.t === 'refused'));
    const refused = frames.find((frame) => frame.t === 'refused')!;
    expect(refused).toMatchObject({
      t: 'refused',
      id: 'a2',
      code: 'stale-session',
      session: 'session-1',
      sessions: [{ id: 'session-1', owner: true }],
    });
    expect(refused.reason).toContain('no longer open');
    // The words went nowhere: a refusal must not fall back to the owner.
    expect(only.injected).toHaveLength(0);
  });

  it('still delivers to the owning conversation when the pet names none', async () => {
    // The older pet contract carries no `session`; it must keep working exactly as before.
    const owner = agentOf('session-1');
    const { emit, connect } = await loaded();
    emit('agent/created', { agent: owner });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.some((frame) => frame.t === 'ready'));
    send({ t: 'say', id: 'a3', text: '老协议', from: '大肥鱼' });
    await until(() => frames.some((frame) => frame.t === 'accepted'));
    expect(frames.find((frame) => frame.t === 'accepted')).toMatchObject({ t: 'accepted', session: 'session-1' });
    expect(owner.injected).toHaveLength(1);
  });

  it('is refused, with the list, when nothing is open to speak into', async () => {
    const { connect } = await loaded();
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await new Promise((done) => setTimeout(done, 100));
    send({ t: 'say', id: 'a4', text: '有人吗', from: '大肥鱼' });
    await until(() => frames.some((frame) => frame.t === 'refused'));
    expect(frames.find((frame) => frame.t === 'refused')).toMatchObject({
      t: 'refused',
      id: 'a4',
      code: 'no-session',
      sessions: [],
    });
  });

  it('is refused when the pet speaks another protocol revision', async () => {
    const { emit, connect } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    const { socket, send } = await connect();
    const closed = new Promise<number>((done) => socket.once('close', (code) => done(code)));
    send({ t: 'hello', v: PROTOCOL_VERSION + 1, name: 'Coo' });
    expect(await closed).toBe(4002);
  });
});

describe('what the pet is told about open conversations', () => {
  it('gets the whole list on the first frame, without asking', async () => {
    const { emit, connect } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    emit('agent/created', { agent: agentOf('session-2') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.some((frame) => frame.t === 'ready'));
    const ready = frames.find((frame) => frame.t === 'ready')!;
    expect(ready).toMatchObject({ t: 'ready', session: 'session-2', pinned: false });
    expect((ready.sessions as Array<{ id: string }>).map((entry) => entry.id)).toEqual(['session-1', 'session-2']);
  });

  it('is told again whenever the menu changes', async () => {
    const { emit, connect } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.some((frame) => frame.t === 'ready'));
    const before = frames.filter((frame) => frame.t === 'session-list').length;
    emit('agent/created', { agent: agentOf('session-2') });
    await until(() => frames.filter((frame) => frame.t === 'session-list').length > before);
    const pushed = frames.filter((frame) => frame.t === 'session-list').at(-1)!;
    expect((pushed.sessions as Array<{ id: string }>).map((entry) => entry.id)).toEqual(['session-1', 'session-2']);

    // A disposed conversation is a menu change too: the pet must stop aiming at it.
    emit('session/disposed', { id: 'session-1' });
    await until(() => {
      const last = frames.filter((frame) => frame.t === 'session-list').at(-1)!;
      return (last.sessions as Array<{ id: string }>).every((entry) => entry.id !== 'session-1');
    });
  });

  it('answers an explicit list-sessions request with the owner named at the top', async () => {
    const { emit, connect } = await loaded();
    emit('agent/created', { agent: agentOf('session-1') });
    emit('agent/created', { agent: agentOf('session-2') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.some((frame) => frame.t === 'ready'));
    send({ t: 'list-sessions' });
    await until(() => frames.some((frame) => frame.t === 'session-list'));
    expect(frames.find((frame) => frame.t === 'session-list')).toMatchObject({
      t: 'session-list',
      owner: 'session-2',
      pinned: false,
    });
  });
});

describe('what a person\'s line becomes', () => {
  it('uses the Host\'s own message factory when it is there', () => {
    const calls: Array<{ content: unknown; source: unknown }> = [];
    const message = buildUserMessage('你好', null, (options) => {
      calls.push(options);
      return { id: 'm1', ...options };
    });
    expect(calls).toHaveLength(1);
    expect(message).toMatchObject({ id: 'm1', source: { kind: 'user' } });
    expect(messageText(message)).toBe('你好');
  });

  it('copies the shape of a message this session already logged, under an id of its own', () => {
    const message = buildUserMessage('你好', { id: 'older', role: 'user', source: { kind: 'user', via: 'console' }, content: [{ type: 'text', text: '旧' }] }, null);
    expect(message).toMatchObject({ role: 'user', source: { kind: 'user', via: 'console' } });
    // The template lends its shape, not its identity: reusing the id logs two messages as one, and
    // dropping it leaves the stored session unloadable.
    expect(idOf(message)).toMatch(UUID);
    expect(idOf(message)).not.toBe('older');
    expect(messageText(message)).toBe('你好');
  });

  it('gives every line it hands over a distinct id', () => {
    const template = { id: 'older', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '旧' }] };
    const first = buildUserMessage('一', template, null);
    const second = buildUserMessage('二', template, null);
    expect(idOf(first)).toMatch(UUID);
    expect(idOf(second)).toMatch(UUID);
    expect(idOf(first)).not.toBe(idOf(second));
  });

  it('falls back to the documented shape when neither is available', () => {
    const message = buildUserMessage('你好', null, null);
    expect(message).toMatchObject({ role: 'user', source: { kind: 'user' } });
    expect(idOf(message)).toMatch(UUID);
    expect(messageText(message)).toBe('你好');
  });

  it('adds an id when the Host\'s factory returns none', () => {
    const message = buildUserMessage('你好', null, (options) => ({ ...options }));
    expect(idOf(message)).toMatch(UUID);
  });

  it('reads a message whose content is one plain string', () => {
    expect(messageText({ role: 'user', content: '你好' })).toBe('你好');
    expect(messageText(null)).toBe('');
  });
});

/**
 * 0.3.0 made `required` the default admission rule for every route, so a route registered without
 * saying anything started answering 401. Everything this plugin serves is Host-local, which is why
 * each row declares `anonymous` — losing one of these silently kills the pet, the panel or the
 * update check on the next upgrade.
 */
describe('route admission on a Host that defaults to required', () => {
  it('claims the pet upgrade route as anonymous', async () => {
    const { upgradeRoutes } = await loaded();
    expect(upgradeRoutes).toHaveLength(1);
    expect(upgradeRoutes[0]).toMatchObject({ path: PET_PATH, auth: 'anonymous' });
  });

  it('registers every panel route as anonymous', async () => {
    const { routes } = await loaded();
    expect(routes.map((route) => route.path)).toEqual(
      expect.arrayContaining([
        '/coopanion/update',
        '/coopanion/do-update',
        '/coopanion/check-update',
        '/coopanion/status',
        '/coopanion/forward',
        '/coopanion/sessions',
        '/coopanion/owner',
      ]),
    );
    expect(routes.filter((route) => route.auth !== 'anonymous')).toEqual([]);
  });
});

describe('session enumeration from the Host sessions service', () => {
  it('offers cold conversations with their titles, and drops subagents', async () => {
    const roster = [
      { id: 'session-live', header: { id: 'session-live', cwd: 'E:\\proj' } },
      { id: 'session-cold', header: { id: 'session-cold', cwd: 'E:\\proj' } },
      { id: 'session-sub', header: { id: 'session-sub', cwd: 'E:\\proj', origin: 'subagent' } },
    ];
    const { emit, connect } = await loaded({
      // `sessionController` is absent on purpose: on 0.2.3 the roster lives on `sessions`, not there.
      sessions: { list: () => roster },
      sessionProjections: {
        getProjections: (session: { id?: string }) => ({ values: { title: session.id === 'session-cold' ? 'Cold title' : 'Live title' } }),
      },
      agents: { get: (id: string) => (id === 'session-live' ? { id } : undefined) },
    });
    emit('agent/created', { agent: agentOf('session-live') });
    const { socket, frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.some(
      (frame) => frame.t === 'session-list'
        && Array.isArray(frame.sessions)
        && (frame.sessions as Array<{ id?: string }>).some((entry) => entry.id === 'session-cold'),
    ));
    socket.close();
    const pushed = frames.filter((frame) => frame.t === 'session-list').at(-1)!.sessions as Array<Record<string, unknown>>;
    expect(pushed.find((entry) => entry.id === 'session-cold')).toMatchObject({ title: 'Cold title' });
    expect(pushed.some((entry) => entry.id === 'session-live')).toBe(true);
    expect(pushed.some((entry) => entry.id === 'session-sub')).toBe(false);
  });
});

describe('urgent delivery and approval fan-out (issues #25, #23)', () => {
  it('steers into a running turn instead of queueing behind it', async () => {
    const steered: unknown[] = [];
    const queued: unknown[] = [];
    const runningAgent = {
      session: { id: 'session-run', cwd: '/w/session-run' },
      status: 'running',
      followup: (message: unknown) => queued.push(message),
      steer: (message: unknown) => steered.push(message),
    };
    const { emit, connect } = await loaded();
    emit('agent/created', { agent: runningAgent });
    const { socket, frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.some((frame) => frame.t === 'ready'));
    send({ t: 'say', id: 's1', text: '停手，别再改文件了', from: '大肥鱼' });
    await until(() => steered.length > 0);
    socket.close();
    expect(steered).toHaveLength(1);
    expect(queued).toHaveLength(0);
  });

  it('forwards an approval from a session that is not the owner, with the session named', async () => {
    const { emit, connect } = await loaded();
    emit('agent/created', { agent: agentOf('session-a') });
    emit('agent/created', { agent: agentOf('session-b') });
    const { socket, frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo' });
    await until(() => frames.some((frame) => frame.t === 'ready'));
    // The newest conversation owns the pet, so this approval belongs to a non-owner session.
    emit('session/event', { id: 'session-a' }, { type: 'approval/asked', data: { toolName: 'pwsh', reason: 'writes a file' } });
    await until(() => frames.some((frame) => frame.t === 'approval'));
    socket.close();
    expect(frames.find((frame) => frame.t === 'approval')).toMatchObject({
      session: 'session-a', name: 'pwsh', reason: 'writes a file',
    });
  });

  it('keeps forwarding a non-owner approval notice when the pet takes answers, and does not duplicate the owner one', async () => {
    const { emit, connect } = await loaded();
    emit('agent/created', { agent: agentOf('session-a') });
    emit('agent/created', { agent: agentOf('session-b') });
    const { frames, send } = await connect();
    send({ t: 'hello', v: PROTOCOL_VERSION, name: 'Coo', caps: ['answers'] });
    await until(() => frames.some((frame) => frame.t === 'ready'));

    // session-b is the owner; its approval is offered through the waterfall (`request`), not as a
    // plain notice. session-a is not the owner, so it still needs the plain notice (issue #23).
    emit('session/event', { id: 'session-b' }, { type: 'approval/asked', data: { toolName: 'pwsh', reason: 'owner prompt' } });
    emit('session/event', { id: 'session-a' }, { type: 'approval/asked', data: { toolName: 'pwsh', reason: 'other prompt' } });
    await until(() => frames.some((frame) => frame.t === 'approval'));
    expect(frames.find((frame) => frame.t === 'approval')).toMatchObject({
      session: 'session-a', name: 'pwsh', reason: 'other prompt',
    });
    await new Promise<void>((done) => setTimeout(done, 60));
    expect(frames.filter((frame) => frame.t === 'approval')).toHaveLength(1);
    expect(frames.some((frame) => frame.t === 'request')).toBe(false);
  });
});
