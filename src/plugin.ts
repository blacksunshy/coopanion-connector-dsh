/**
 * The bridge's Host half: a DSH bundle plugin that gives the Coopanion pet one local WebSocket,
 * tells it what DSH is doing, and submits the pet's words to the conversation that owns it.
 *
 * The pet is a second mouth for one conversation. It hears notices (a turn began, a reply landed,
 * a tool is waiting on approval) and it may speak (its words become a `user/message` on the owning
 * agent through `followup`). It is not an input channel for anyone else: the socket binds to the
 * Host's own loopback web server and refuses a connection whose Host header is not loopback.
 *
 * DSH says nothing when a person merely switches tabs, so the owner pointer can only move on real
 * activity. The pet therefore asks for the live sessions (`list-sessions`) and names one itself
 * (`pick`), and it can hand the pointer back (`unpin`).
 *
 * Loaded from `cordis.patch.yml` as one row; see README.md for install and protocol.
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { PET_PATH, PROTOCOL_VERSION, PetHub } from './pet-hub.ts';
import { AgentRegistry, isPersonActionEvent, noticeOf, type LiveAgent as LiveAgentLike, type SessionEventLike } from './session-watch.ts';
import { readForwardState, writeForwardState } from './forward-state.ts';
import { argumentNames, assistantText, carriesBridgePrefix, questionTextOf, reasonText, type HostFrame } from './protocol.ts';
import { createConversation, type SessionCommandsLike, type WorkspaceLike } from './new-session.ts';
import { bridgeLogFiles } from './bridge-log.ts';
import { checkUpdate, currentVersion, performUpdate, type CheckUpdateResult } from './update.ts';
import {
  racePetWithDesktop,
  resolveAskMode,
  swapRequestSignal,
  type DesktopAdapter,
  type DesktopSettled,
} from './prompt-race.ts';

/** Kept for the Host's own checks; a person's message may quote the pet's name in either language. */
const LOOPBACK = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|\[::1\])(:\d+)?$/i;

/**
 * How long the pet may hold a prompt before it is handed back to the desktop answerer.
 *
 * Five minutes was long enough that a person watching the DSH window saw no approval card for the
 * whole wait (issue #20). The pet normally answers in seconds, so two minutes is a safer default;
 * `COOPANION_ASK_TTL_MS` overrides it for anyone who wants the pet to hold it longer. Clamped so a
 * typo cannot leave a prompt stalled for hours or expire before the pet can reply.
 */
function resolveAskTtl(raw: string | undefined): number {
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 2 * 60 * 1000;
  return Math.min(Math.max(parsed, 15_000), 30 * 60 * 1000);
}

type PromptKind = 'approval' | 'question';
type ApprovalDecision = 'allowed-once' | 'rejected' | 'cancelled';
type QuestionAnswer = { id: string; selected: string[]; custom?: string };

interface PendingAsk {
  kind: PromptKind;
  answer(decision?: ApprovalDecision, answers?: QuestionAnswer[]): boolean;
  close(outcome: 'expired' | 'cancelled'): void;
}

interface OpenAsk<T> {
  readonly result: Promise<T | undefined>;
  readonly close: (outcome: 'expired' | 'cancelled') => void;
}

const APPROVAL_DECISIONS = new Set(['allowed-once', 'rejected', 'cancelled']);

/**
 * DSH's own approval answerer resolves to one of the four vocabulary outcomes. Only a real
 * decision counts as the desktop answering; `unavailable` (no answerer / delegated / a throwing
 * listener) leaves the pet as the remaining answerer, exactly as the old serial path did.
 */
const approvalAdapter: DesktopAdapter<ApprovalDecision> = {
  isAnswer: (value) => typeof value === 'string' && APPROVAL_DECISIONS.has(value),
  fromPet: (value) => value,
  fromDesktop: (settled) => {
    if (settled.kind === 'value' && typeof settled.value === 'string' && APPROVAL_DECISIONS.has(settled.value)) {
      return settled.value;
    }
    return 'unavailable';
  },
};

interface QuestionBatch { answers: QuestionAnswer[] }

function isQuestionBatch(value: unknown): value is QuestionBatch {
  const answers = (value as { answers?: unknown } | null | undefined)?.answers;
  return Array.isArray(answers) && answers.length > 0;
}

const questionAdapter: DesktopAdapter<QuestionAnswer[]> = {
  isAnswer: isQuestionBatch,
  fromPet: (value) => ({ answers: value }),
  fromDesktop: (settled) => {
    if (settled.kind === 'value' && isQuestionBatch(settled.value)) return settled.value;
    if (settled.kind === 'error') throw settled.error;
    throw new Error('no user-questions answerer accepted the request');
  },
};

/**
 * DSH's per-route admission rule. 0.3.0 made "required" the default, so a route that used to be
 * reachable without a browser cookie started answering 401 to the pet, the panel and the update
 * check alike. Host-local endpoints declare `anonymous` explicitly.
 */
type WebAuthRule = 'anonymous' | 'required' | 'deny' | ((request: unknown) => 'anonymous' | 'required' | 'deny');

interface DshContext {
  inject(services: string[], callback: (scoped: DshContext) => void): void;
  effect(callback: () => void | (() => void)): void;
  on(event: string, listener: (...args: never[]) => void, options?: { global?: boolean; prepend?: boolean }): () => void;
  get(name: string): unknown;
  logger?: { info(text: string): void; warn(text: string): void };
  webServer?: {
    registerUpgrade(route: {
      path: string;
      handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
      auth?: WebAuthRule;
    }): () => void;
    register(route: {
      kind: 'exact' | 'prefix';
      path: string;
      handler: (req: IncomingMessage, res: DshResponse) => void | Promise<void>;
      auth?: WebAuthRule;
    }): () => void;
  };
}

interface DshResponse {
  writeHead(status: number, headers?: Record<string, string>): void;
  end(body?: string): void;
}

/** `agent/created` payload. */
interface CreatedPayload {
  agent?: {
    session?: { id?: string; header?: { cwd?: string; parentSession?: string; origin?: string } };
    followup?(message: unknown): void;
    inject?(message: unknown): void;
  };
}

interface SessionEventPayload {
  session?: { id?: string };
  event?: SessionEventLike;
}

const PLUGIN_NAME = 'coopanion-connector-dsh';

/** 后台自动检查更新的间隔。GitHub API 对匿名客户端有 60 req/min 限制，30 min 足够。 */
const AUTO_CHECK_INTERVAL_MS = 30 * 60 * 1000;
/** Host 启动后先等这么久再跑第一次检查，别跟 DSH 自己的启动抢网络。 */
const AUTO_CHECK_INITIAL_DELAY_MS = 30 * 1000;
/**
 * 后台自动检查是否默认开启。
 *
 * 默认 **false** — 用户没显式授权的情况下不要主动连 GitHub。手动 `POST /coopanion/check-update` 路由
 * 和 `/coopanion/update` 页面的"检查"按钮不受影响，仍然可用。
 * 设环境变量 AUTO_UPDATE_CHECK=1 可开启后台定时检查。
 */
const AUTO_CHECK_ENABLED = Boolean(process.env.AUTO_UPDATE_CHECK) || process.env.AUTO_UPDATE_CHECK === '1';

/**
 * Auto-follow：人在哪说话、桌宠就跟着哪条会话。这是默认行为，但你关掉 pin 可能就是不想
 * 让它悄悄挪走；或者你在 B 会话里只是想让桌宠继续往 A 里派活，这时"自动跳会话"就是干扰。
 * 设环境变量 `AUTO_FOLLOW=0` 可关掉它；设 `1` 或不设则保持默认。
 *
 * 关掉后，人在 B 会话说话不会把 owner 从 A 切过去；但桌宠**显式** `pick` 的动作仍然生效，
 * 因为那是人通过桌宠面板做出的选择 —— 跟 pin 同级、比任何自动行为都强。
 *
 * 每次查询当前环境变量，所以 DSH 进程启动前设、或重启前改 env 文件，都会生效。
 */
function autoFollowEnabled(): boolean {
  const v = process.env.AUTO_FOLLOW;
  return !(v === '0' || v === 'false');
}

/**
 * Proof of load, appended once per activation.
 *
 * A bundle that fails to resolve or activate leaves no other trace: the profile still lists it and
 * the built file still imports by hand. This line is what tells those two apart, and which process
 * the Host actually runs the bridge in. It lives inside `apply` because a bundler drops a
 * top-level side effect from a module that only exports.
 */
function proveLoad(): void {
  const line = `${JSON.stringify({
    at: new Date().toISOString(),
    pid: process.pid,
    execPath: process.execPath,
    argv: process.argv.slice(0, 6),
    cwd: process.cwd(),
  })}\n`;
  // One line per platform destination, so a Host whose data directory differs is still covered.
  for (const file of bridgeLogFiles()) {
    try {
      appendFileSync(file, line);
    } catch {
      // a Host without that directory still runs; the proof is a convenience, not a requirement
    }
  }
}

/**
 * Socket-level errors that the Host's own HTTP/WS upgrade handler can leave without a listener on
 * Windows: an `ECONNRESET` that arrives after the socket's `close` has already removed the Host's
 * `error` listener bubbles up as an uncaught exception, and `dsh-app-boot` treats every uncaught
 * exception as fatal (issue #17). These errors are never the pet's fault — they are a peer resetting
 * a loopback connection during connect/reconnect — so swallowing them keeps the Host alive while
 * leaving real bugs (anything else) to crash loudly, exactly as before.
 *
 * Implemented with `setUncaughtExceptionCaptureCallback`, which runs INSTEAD of the Host's plain
 * `uncaughtException` listener: a non-socket error is re-thrown, so the default crash (and its
 * stack) still happens. If the Host already installed a capture callback we leave it alone and fall
 * back to a best-effort listener that only logs.
 */
const SOCKET_ERROR_CODES = new Set([
  'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ERR_STREAM_PREMATURE_CLOSE',
]);
function installSocketErrorGuard(logger: (line: string) => unknown): void {
  const report = (line: string): void => {
    try { logger(line); } catch { /* logger may not be ready */ }
  };
  if (typeof (process as { setUncaughtExceptionCaptureCallback?: unknown }).setUncaughtExceptionCaptureCallback !== 'function') return;
  try {
    (process as { setUncaughtExceptionCaptureCallback(cb: (err: Error) => void): void }).setUncaughtExceptionCaptureCallback((err: Error) => {
      const code = (err as { code?: string } | null)?.code;
      if (code && SOCKET_ERROR_CODES.has(code)) {
        report(`[coopanion-connector-dsh] swallowed socket error (kept Host alive): ${err.message}`);
        return;
      }
      // Anything else is a real bug: re-throw so the process still crashes with the original stack.
      throw err;
    });
  } catch {
    // The Host already owns the capture callback; best we can do is log socket errors plainly.
    process.on('uncaughtException', (err: Error) => {
      const code = (err as { code?: string } | null)?.code;
      if (code && SOCKET_ERROR_CODES.has(code)) {
        report(`[coopanion-connector-dsh] socket error reached uncaughtException: ${err.message} (Host will still exit)`);
      }
    });
  }
}

/**
 * A structured debug line, appended to the same jsonl as `proveLoad`.
 *
 * Opt in with `DEBUG_BRIDGE=1` (any truthy value). All normal operations keep silent; this is
 * for diagnosing "no conversation is open" gaps on hosts whose event emission is unclear.
 * Each line carries a `tag` so the reader can grep for only the signal they care about.
 */
const DEBUG_BRIDGE = Boolean(process.env.DEBUG_BRIDGE) || process.env.DEBUG_BRIDGE === '1';
function debug(tag: string, detail?: unknown): void {
  if (!DEBUG_BRIDGE) return;
  writeBridgeLine(tag, detail);
}

/**
 * An always-on lifecycle line, written regardless of `DEBUG_BRIDGE`.
 *
 * These are the few milestones a person needs to answer "did the plugin load and register its
 * routes" without setting an env var and restarting the Host. Verbose event traces stay behind
 * `debug()`. Each line carries a `tag`, so `Select-String -Pattern '"tag"'` on the jsonl shows
 * only the signal.
 */
function logLine(tag: string, detail?: unknown): void {
  writeBridgeLine(tag, detail);
}

function writeBridgeLine(tag: string, detail?: unknown): void {
  try {
    const line = `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, tag, detail })}\n`;
    for (const file of bridgeLogFiles()) {
      try { appendFileSync(file, line); } catch { /* path unwritable on this host */ }
    }
  } catch { /* best-effort; never let logging break the bridge */ }
}

/**
 * Best-effort read of the address the Host's web server listens on.
 *
 * The desktop Host picks a new port on every launch, so a person configuring the pet cannot
 * know it in advance. DSH does not hand the plugin a typed `address()`, so this probes the
 * common shapes a web-server wrapper exposes and returns the first `host:port` it finds, or
 * `null` when none is reachable (the first request then fills it in from its `Host` header).
 */
function probeListeningAddress(webServer: unknown): string | null {
  const ws = webServer as {
    address?: () => unknown;
    server?: { address?: () => unknown };
    httpServer?: { address?: () => unknown };
  };
  const candidates = [
    () => ws.address?.call(ws),
    () => ws.server?.address?.call(ws.server),
    () => ws.httpServer?.address?.call(ws.httpServer),
  ];
  for (const get of candidates) {
    try {
      const addr = get();
      if (addr && typeof addr === 'object') {
        const a = addr as { address?: string; port?: number };
        if (a.port) return `${a.address && a.address !== '::' ? a.address : '127.0.0.1'}:${a.port}`;
      }
    } catch { /* try the next shape */ }
  }
  return null;
}

/** JSON.stringify that tolerates circular refs — replaces them with `[Circular]`. */
function safeStringify(value: unknown, space: number = 0): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(value, (_k: string, v: unknown) => {
      if (typeof v === 'object' && v !== null) {
        if (seen.has(v as object)) return '[Circular]';
        seen.add(v as object);
      }
      return v;
    }, space);
  } catch {
    return String(value);
  }
}

/** The module whose `createUserMessage` builds the exact user-role message `followup` accepts. */
const LLM_MODULE = '@deepseek-ai/dsh-llm';

/**
 * The factory that knows DSH's own user-message shape, resolved from the Host's module table.
 *
 * `followup` validates what it is handed, so a hand-rolled message is the last resort: the Host's
 * own factory is preferred, then the shape learned from a real `user/message` event.
 */
let factory: ((options: { content: unknown; source: unknown }) => unknown) | null | undefined;

async function resolveFactory(): Promise<((options: { content: unknown; source: unknown }) => unknown) | null> {
  if (factory !== undefined) return factory;
  try {
    const mod = (await import(LLM_MODULE)) as { createUserMessage?: unknown };
    factory = typeof mod.createUserMessage === 'function'
      ? (mod.createUserMessage as (options: { content: unknown; source: unknown }) => unknown)
      : null;
  } catch {
    factory = null;
  }
  return factory;
}

/**
 * A message that enters the session log must carry an identity of its own.
 *
 * DSH validates every stored event before it replays a session, and a `user/message` without a
 * non-empty `id` makes the whole session unloadable — one such line costs the entire history. The
 * other half of the same rule is that a reused id merges two messages into one. So each shape below
 * leaves with a fresh id, and a factory that already stamped one keeps it.
 */
function withOwnId(message: unknown): unknown {
  const id = (message as { id?: unknown } | null)?.id;
  if (typeof id === 'string' && id !== '') return message;
  return { ...(message as object), id: randomUUID() };
}

/**
 * The shapes this plugin can hand `followup`, best first: DSH's own factory, the shape of a real
 * message this session already logged, and finally the documented user-role shape.
 *
 * @param factoryOverride - the Host's own factory, or null when the module is not resolvable.
 */
export function buildUserMessage(
  text: string,
  template: unknown,
  factoryOverride: ((options: { content: unknown; source: unknown }) => unknown) | null = factory ?? null,
): unknown {
  if (factoryOverride) {
    try {
      return withOwnId(factoryOverride({ content: [{ type: 'text', text }], source: { kind: 'user' } }));
    } catch {
      // fall through to the shapes below
    }
  }
  if (template && typeof template === 'object') {
    const base = template as { content?: unknown; source?: unknown };
    // The template lends its shape, never its identity: copying the id logs two messages as one.
    return { ...base, id: randomUUID(), content: [{ type: 'text', text }] };
  }
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

/**
 * One row of `sessionController.list()` — the Host's own sidebar, as much of it as this bridge reads.
 *
 * Only the fields that carry a decision are declared. `agentAvailable` is the important one: it says
 * whether this process already holds an Agent for the conversation, which is exactly the difference
 * between "a conversation we can speak into" and "a name we can show".
 */
interface ListedSessionRow {
  sessionId?: unknown;
  cwd?: unknown;
  running?: unknown;
  parentSessionId?: unknown;
  origin?: unknown;
  agentAvailable?: unknown;
  projections?: { values?: { title?: unknown } } | undefined;
}

/**
 * Ask DSH which conversations exist — the same list its sidebar shows.
 *
 * `sessionController.list()` is the Host's own answer to that question, documented as reading every
 * visible Session *without resuming an Agent*. It is the only enumeration that is both complete and
 * free: `workspaceRegistry.list()` reports `sessionIds` already filtered down by DSH's access
 * control, which on a desktop Host is what left this bridge looking at zero sessions while the
 * person had sixteen open.
 *
 * Answers an empty array when the Host exposes no such method, so an older build costs the pet the
 * extra rows rather than the whole list.
 */
async function listSessionsFromHost(
  controller: unknown,
  onFailure?: (message: string) => void,
): Promise<ListedSessionRow[]> {
  if (!controller) {
    // `sessionController` is injected *after* the plugin's apply runs, so the rescan at startup
    // lands here every time on a healthy Host. That is ordering, not a failure: the rescan is
    // repeated once the pet connects (and again on demand), by which point the service exists.
    // Reporting it as a failure just put a scary line in the log on every boot.
    return [];
  }
  const list = (controller as { list?: unknown }).list;
  if (typeof list !== 'function') {
    // The controller is present but has no list: a genuinely older Host, worth one line.
    onFailure?.('sessionController is present but exposes no list(); the pet only sees conversations this process attached');
    return [];
  }
  try {
    // DSH 0.3 reads a cursor and an abort signal. The cursor is still optional; the signal is not
    // for a Host that touches it, and its absence used to surface as an empty list rather than an
    // error because the failure was swallowed on the way out.
    const answer = await (list as (request?: unknown, signal?: AbortSignal) => Promise<unknown>)
      .call(controller, {}, new AbortController().signal);
    const items = (answer as { items?: unknown } | null | undefined)?.items;
    return Array.isArray(items) ? (items as ListedSessionRow[]) : [];
  } catch (err) {
    onFailure?.(`sessionController.list failed: ${(err as Error).message}`);
    return [];
  }
}

/**
 * Ask DSH's `sessions` service which conversations exist — the enumeration the desktop sidebar and
 * the `session/control` baseline both read.
 *
 * `sessionController` is the Remote API (`session/create`, `session/events`, `session/cancel`, …)
 * and exposes no `list()`; asking it was why the pet only ever saw the one conversation this process
 * had resumed. `ctx.sessions.list()` returns every durable Session (live or cold), with each one's
 * working directory on `header` and its title on `sessionProjections`. A cold Session is reported
 * `agentAvailable: false` on purpose: opening the picker must not resume every conversation on the
 * machine, it must only name them.
 *
 * Shape-tolerant: an older Host exposes neither service, so this answers nothing and the other
 * sources stand.
 */
function listSessionsFromServices(scoped: DshContext): ListedSessionRow[] {
  const svc = scoped.get('sessions') as { list?: unknown } | undefined;
  let sessions: unknown;
  try {
    const anyList = svc?.list as unknown;
    if (typeof anyList === 'function') {
      sessions = (anyList as () => unknown).call(svc);
    } else if (anyList && typeof (anyList as { getSnapshot?: unknown }).getSnapshot === 'function') {
      // Some builds expose the roster as a reactive signal whose snapshot is `{ byId }`.
      const snap = (anyList as { getSnapshot: () => unknown }).getSnapshot() as { byId?: Record<string, unknown> } | unknown[] | undefined;
      sessions = Array.isArray(snap)
        ? snap
        : snap && typeof snap === 'object'
          ? Object.values((snap as { byId?: Record<string, unknown> }).byId ?? {})
          : undefined;
    } else if (Array.isArray(svc)) {
      sessions = svc;
    }
  } catch {
    return [];
  }
  if (!Array.isArray(sessions)) return [];

  const agentsSvc = scoped.get('agents') as { get?: (id: string) => unknown } | undefined;
  const projections = scoped.get('sessionProjections') as { getProjections?: (session: unknown) => unknown } | undefined;

  const rows: ListedSessionRow[] = [];
  for (const session of sessions as Array<Record<string, unknown>>) {
    if (!session || typeof session !== 'object') continue;
    const header = (session.header ?? {}) as { id?: unknown; cwd?: unknown; origin?: unknown };
    const id = String(session.id ?? header.id ?? '');
    if (!id) continue;
    if (header.origin === 'subagent') continue;
    // A live Agent is the difference between "can be spoken into now" and "a name worth offering".
    let live: unknown;
    try { live = agentsSvc?.get?.(id); } catch { live = undefined; }
    // The title lives on the projections a full Session carries; a roster summary may already hold
    // it directly. Try both, in that order.
    let title: unknown;
    try {
      const snapshot = projections?.getProjections?.(session) as { values?: { title?: unknown } } | undefined;
      title = snapshot?.values?.title;
    } catch { /* projection unavailable for this entry */ }
    if (typeof title !== 'string' && typeof session.title === 'string') title = session.title;
    rows.push({
      sessionId: id,
      cwd: typeof header.cwd === 'string' ? header.cwd : typeof session.cwd === 'string' ? session.cwd : '',
      running: live !== undefined,
      origin: header.origin,
      agentAvailable: live !== undefined,
      projections: typeof title === 'string' ? { values: { title } } : undefined,
    });
  }
  return rows;
}

/** The title DSH holds for a listed conversation, or '' when it has none yet. */
function titleOfRow(row: ListedSessionRow): string {
  const title = row.projections?.values?.title;
  return typeof title === 'string' ? title : '';
}

/**
 * Read rows from an enumeration that may be a plain array or a 0.3-style Remote stream.
 *
 * The stream keeps emitting upserts instead of closing, so iteration stops at the first frame
 * that carries no `sessionIds`, when the answer is finite, or after a short budget — whichever
 * comes first. A Host answering neither shape contributes nothing, which is what the registry
 * silently did after 0.3.0 turned its `list` into a stream.
 */
async function collectListedWorkspaces(listed: unknown, budgetMs = 200): Promise<Array<{ sessionIds?: string[] }>> {
  if (Array.isArray(listed)) return listed as Array<{ sessionIds?: string[] }>;
  if (listed === null || typeof (listed as AsyncIterable<unknown>)?.[Symbol.asyncIterator] !== 'function') return [];
  const rows: Array<{ sessionIds?: string[] }> = [];
  const iterator = (listed as AsyncIterable<unknown>)[Symbol.asyncIterator]();
  const deadline = Date.now() + budgetMs;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const next = await Promise.race([
        iterator.next(),
        new Promise<'deadline'>((resolve) => {
          const timer = setTimeout(() => resolve('deadline'), remaining);
          timer.unref?.();
        }),
      ]);
      if (next === 'deadline') break;
      if (next.done === true) break;
      const row = next.value as { sessionIds?: unknown } | undefined;
      if (!Array.isArray(row?.sessionIds)) break;
      rows.push(row as { sessionIds?: string[] });
    }
  } finally {
    void iterator.return?.(undefined);
  }
  return rows;
}

/**
 * Pick up conversations DSH knows about, whether or not this process holds an Agent for them.
 *
 * Two things were wrong before 0.2.24, and they compounded:
 *
 *   1. The enumeration read `workspaceRegistry.list()`, whose `sessionIds` DSH filters through
 *      access control. On a desktop Host that answered zero, so this function registered nothing
 *      and only `agent/created` ever filled the map — two conversations on a machine with sixteen
 *      open.
 *   2. A conversation present on disk but not resumed has no Agent here, so it was dropped as
 *      unusable. That is true for *delivery*, but it left the pet unable to even read the names of
 *      the conversations the person was choosing between.
 *
 * So the list is now DSH's, and rows split two ways: ones with an Agent are registered as before,
 * ones without are remembered by the registry and shown to the pet without a mouth. Speaking into
 * one still works — DSH attaches an Agent on demand (see the `say` path) — but nothing here resumes
 * sixteen conversations to fill a menu.
 *
 * Still best-effort: the Host's internal surface is not typed here, so an unknown shape costs the
 * pet rows, never the plugin.
 */
async function rescanExistingSessions(
  scoped: DshContext,
  agents: AgentRegistry,
  log: (tag: string, detail?: unknown) => void,
): Promise<void> {
  type AnyObj = Record<string, unknown>;
  try {
    const controller = scoped.get('sessionController') as AnyObj | undefined;
    const registry = scoped.get('workspaceRegistry') as { list?: () => unknown } | undefined;

    // 1. The candidate set: DSH's own list first, then the workspace registry for whatever it adds.
    //    The two disagree on purpose — the registry knows which project a conversation belongs to,
    //    the list knows which conversations exist — and a conversation is worth showing to the pet
    //    if either source names it.
    const ids = new Set<string>();
    // The Remote `sessionController.list` (when a Host has one) and the durable `sessions` service
    // disagree on what they know, so both are read and merged by id. Service rows carry the title;
    // controller rows may carry liveliness the service does not, and win on a conflict.
    const controllerRows = await listSessionsFromHost(controller, (message) => {
      log('rescan-list-failed', { message });
    });
    const serviceRows = listSessionsFromServices(scoped);
    const rowById = new Map<string, ListedSessionRow>();
    const putRow = (row: ListedSessionRow): void => {
      const id = String(row.sessionId ?? '');
      if (!id) return;
      const prev = rowById.get(id);
      rowById.set(id, prev ? { ...prev, ...row, projections: row.projections ?? prev.projections } : row);
    };
    for (const row of serviceRows) putRow(row);
    for (const row of controllerRows) putRow(row);
    const rows: ListedSessionRow[] = [...rowById.values()];
    for (const row of rows) {
      const id = String(row.sessionId ?? '');
      if (id) ids.add(id);
    }
    try {
      for (const workspace of await collectListedWorkspaces(registry?.list?.())) {
        for (const id of workspace.sessionIds ?? []) if (id) ids.add(id);
      }
    } catch { /* registry shape unknown */ }

    // 2. Try to obtain an agent object per id from whatever the controller exposes.
    const registered = new Set<string>();
    /** Registers one candidate; false when it cannot be spoken into or carries no session id. */
    const register = (id: string, candidate: unknown): boolean => {
      const a = candidate as { followup?: unknown; session?: { id?: string } } | undefined;
      if (!a || typeof a.followup !== 'function' || !a.session?.id) return false;
      agents.add(String(a.session.id), a as never);
      registered.add(id);
      return true;
    };
    const getters = ['get', 'agent', 'getAgent', 'session', 'getSession'] as const;
    for (const id of ids) {
      let agent: unknown = undefined;
      for (const name of getters) {
        const fn = (controller as AnyObj | undefined)?.[name] as ((id: string) => unknown) | undefined;
        if (typeof fn !== 'function') continue;
        try { agent = fn.call(controller, id); } catch { continue; }
        if (agent) break;
      }
      // Also accept `controller.agents` / `.sessions` as a Map/array of agent-like objects.
      if (!agent) {
        for (const coll of ['agents', 'sessions', 'live'] as const) {
          const c = (controller as AnyObj | undefined)?.[coll];
          if (c instanceof Map) { agent = c.get(id); break; }
          if (Array.isArray(c)) {
            agent = c.find((x) => (x as { session?: { id?: string } })?.session?.id === id);
            break;
          }
        }
      }
      register(id, agent);
    }

    // 3. If the controller exposes a flat collection of agents directly, register those too.
    //    `list` is deliberately absent: it is the async enumeration read in step 1, and reading a
    //    function as if it were a collection is how this probe used to hide its own failure.
    for (const coll of ['agents', 'sessions', 'live'] as const) {
      const c = (controller as AnyObj | undefined)?.[coll];
      const items: unknown[] = c instanceof Map ? [...c.values()] : Array.isArray(c) ? c : [];
      for (const item of items) {
        const sid = String((item as { session?: { id?: string } })?.session?.id ?? '');
        if (sid) register(sid, item);
      }
    }

    // 4. Async entry points. On DSH 0.2.1-rc.5 `controller.agents` is an ApiSessionAgentController
    //    whose `resolveAgent(id)` answers a Promise, which every synchronous probe above misses: the
    //    reported symptom was `sessionIds: 2, registered: 0` even though the sessions were open.
    //
    //    Only ids DSH reports as already having an Agent are resolved: `resolveAgent` *resumes* a
    //    conversation, and resuming every conversation on the machine to fill a picker would turn
    //    opening a menu into loading sixteen session logs. A cold row is left cold on purpose.
    const available = new Set<string>();
    for (const row of rows) {
      const id = String(row.sessionId ?? '');
      // Older Hosts may not report `agentAvailable` at all; assume available so behaviour there is
      // exactly what it was before this field existed.
      if (id && row.agentAvailable !== false) available.add(id);
    }
    // A Host with no `list()` at all tells us nothing about availability, so every candidate stays
    // eligible: that is the pre-0.2.24 path, and it must not become "nothing is resumable".
    const listUnavailable = rows.length === 0;
    let fromAsync = 0;
    let holder: AnyObj | undefined;
    try { holder = (controller as AnyObj | undefined)?.agents as AnyObj | undefined; } catch { holder = undefined; }
    if (holder && !(holder instanceof Map) && !Array.isArray(holder)) {
      for (const id of ids) {
        if (registered.has(id) || (!listUnavailable && !available.has(id))) continue;
        for (const name of ['resolveAgent', 'get', 'getAgent'] as const) {
          const fn = holder[name];
          if (typeof fn !== 'function') continue;
          try {
            const found = await (fn as (id: string) => unknown).call(holder, id);
            // `resolveAgent` may answer `{ agent }`; a plain agent is accepted too.
            const unwrapped = (found as { agent?: unknown } | null)?.agent ?? found;
            if (register(id, unwrapped)) { fromAsync++; break; }
          } catch { /* try the next entry point */ }
        }
      }
    }

    // 5. Everything DSH lists that still has no Agent here becomes a row the pet can *read*.
    //
    //    This is the half that was missing entirely: the sidebar showed sixteen conversations and
    //    the bridge offered two, so the pet's picture of "where the person might be" was wrong
    //    before it ever chose a target. Subagents are dropped (they are never an owner and never
    //    an answer to "which conversation"), and archived ones too.
    const cold = rows
      .filter((row) => {
        const id = String(row.sessionId ?? '');
        if (!id || registered.has(id)) return false;
        if (String(row.parentSessionId ?? '') !== '') return false;
        return row.origin !== 'subagent';
      })
      .map((row) => ({
        id: String(row.sessionId),
        cwd: typeof row.cwd === 'string' ? row.cwd : '',
        title: titleOfRow(row),
        running: row.running === true,
      }));
    const listed = agents.noteListed(cold);

    log('rescan-existing', { sessionIds: ids.size, registered: registered.size, fromAsync, listed, serviceRows: serviceRows.length, controllerRows: controllerRows.length });
  } catch (err) {
    log('rescan-existing-failed', { error: (err as Error).message });
  }
}

/**
 * Open one conversation DSH lists but this process holds no Agent for, and register it.
 *
 * `resolveAgent` is the Host's own "attach an Agent to this existing conversation" call — the same
 * one the settings window reaches for when a conversation is opened from the sidebar. It costs a
 * resumed session log, which is exactly why it is called here (for the one conversation the pet is
 * about to speak into) and never while filling the list.
 *
 * Answers the registered agent, or null when the Host declines (archived, already owned elsewhere,
 * gone from disk) — the caller refuses in that case rather than guessing at another target.
 */
async function attachSession(
  scoped: DshContext,
  agents: AgentRegistry,
  sessionId: string,
  log: (tag: string, detail?: unknown) => void,
): Promise<LiveAgentLike | null> {
  const controller = scoped.get('sessionController') as Record<string, unknown> | undefined;
  const holder = controller?.agents as Record<string, unknown> | undefined;
  const resolve = holder?.resolveAgent;
  if (typeof resolve !== 'function') {
    log('attach-session-unsupported', { sessionId });
    return null;
  }
  try {
    const found = await (resolve as (id: string) => Promise<unknown>).call(holder, sessionId);
    // `resolveAgent` answers `{ agent }` on the documented shape and a bare agent on some builds;
    // it may also answer `{ error }`, which is a refusal and not an agent.
    const candidate = (found as { agent?: unknown } | null | undefined)?.agent ?? found;
    const a = candidate as LiveAgentLike | undefined;
    if (!a || typeof a.followup !== 'function' || String(a.session?.id ?? '') !== sessionId) {
      log('attach-session-refused', { sessionId, shape: found === undefined ? 'undefined' : typeof found });
      return null;
    }
    agents.add(sessionId, a);
    log('attach-session', { sessionId });
    return a;
  } catch (err) {
    // A conversation archived between the list and the say lands here, as does one another window
    // holds. Both mean "not this one", which the caller turns into a refusal with a code.
    log('attach-session-failed', { sessionId, error: (err as Error).message });
    return null;
  }
}

export default {
  name: PLUGIN_NAME,
  apply(root: DshContext): void {    proveLoad();
    installSocketErrorGuard((line) => {
      const logger = root.get('logger') as { warn?(m: string): void } | undefined;
      logger?.warn?.(line);
    });
    const askModeSetting = resolveAskMode(process.env.COOPANION_ASK_MODE);
    // `root.webServer` is a cordis service accessor: reading it without an inject throws and the
    // whole apply() dies before the try below, taking every registered route with it (issue #9).
    // `get()` is the safe read — undefined when the Host runs no web console.
    logLine('apply-started', {
      hasWebServer: Boolean(root.get('webServer')),
      autoFollow: autoFollowEnabled(),
      askMode: askModeSetting.mode,
    });
    const agents = new AgentRegistry();
    // DSH's archive set, read at each ownership decision: an archived Session stays live but every
    // model step proposed for it is rejected, so speaking into one would end as `blocked`.
    agents.setArchivedCheck((id) => {
      const registry = root.get('workspaceRegistry') as { archivedSessionIds?: readonly string[] } | undefined;
      return registry?.archivedSessionIds?.includes(id) ?? false;
    });
    /** The directory of the newest conversation seen, so a pet-made session lands in the same project. */
    let knownCwd: string | null = null;
    /** The Host's listening `host:port`, captured once from the first request when available. */
    let capturedHost: string | null = null;
    // 恢复上次的转发开关；没有状态文件时用 AgentRegistry 的默认值（true，即默认开）
    {
      const persisted = readForwardState();
      if (persisted !== null) agents.toggleForward(persisted);
    }
    let hub: PetHub | null = null;
    const pending: HostFrame[] = [];
    /** The last `user/message` DSH appended, used as the template for the pet's own submissions. */
    let userTemplate: unknown = null;
    /** The `ask_user_question` call the person is still answering; cleared by its own result. */
    let askCallId: string | null = null;

    const log = (level: 'info' | 'warn', text: string): void => {
      try {
        if (level === 'warn') root.logger?.warn(`[${PLUGIN_NAME}] ${text}`);
        else root.logger?.info(`[${PLUGIN_NAME}] ${text}`);
      } catch {
        // a Host without a logger still runs; the notice is not worth failing over
      }
    };
    if (!askModeSetting.recognized) {
      log('warn', `COOPANION_ASK_MODE=${JSON.stringify(process.env.COOPANION_ASK_MODE)} is not "parallel" or "serial"; using "parallel"`);
    }

    /** Notices sent while no pet is listening are dropped: a stale turn is worse than a missed one. */
    const notify = (frame: HostFrame): void => {
      hub?.send(frame);
    };

    /**
     * Hand the pet the current list of open conversations.
     *
     * Called whenever one is opened or disposed, even if the owner did not move: a pet told only
     * about owner changes still believes a conversation it is holding is open after it is gone,
     * which is how a `say` ends up addressed to something that no longer exists.
     */
    const pushSessions = (): void => {
      if (!hub?.connected) return;
      hub.send({ t: 'session-list', sessions: agents.listSessions(), pinned: agents.isPinned, owner: agents.ownerSession });
    };

    /**
     * Whether the connected pet can take a prompt itself: bound to a conversation and declaring
     * `answers` in `hello`. The declaration is the person's switch — without it the pet keeps the
     * plain `approval` / `question` notices and never sees a `request`.
     */
    const petTakesAnswers = (): boolean => hub !== null && hub.boundState && hub.capabilities.has('answers');

    /**
     * The projects a `new` may target, with how many conversations each one has open.
     *
     * Membership is read the way DSH records it (`sessionIds`), with the directory as a fallback
     * for conversations that live in a workspace's path without being listed under it. Archived
     * sessions are already gone from `listSessions`, so a workspace with everything archived shows
     * zero open and the pet knows it has to create one.
     */
    const workspaceRows = (): Array<{ id: string; path: string; sessions: number; owner: boolean }> => {
      const registry = root.get('workspaceRegistry') as { list?(): WorkspaceLike[] } | undefined;
      const workspaces = registry?.list?.() ?? [];
      const live = agents.listSessions();
      const ownerSession = agents.ownerSession;
      const key = (path: string): string => {
        const trimmed = path.trim().replace(/[\\/]+$/, '').replace(/\\/g, '/');
        return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
      };
      return workspaces.map((workspace) => {
        const ids = new Set(workspace.sessionIds);
        const open = live.filter((session) => ids.has(session.id)
          || (workspace.path !== '' && session.cwd !== '' && key(session.cwd) === key(workspace.path)));
        return {
          id: workspace.id,
          path: workspace.path,
          sessions: open.length,
          owner: open.some((session) => session.id === ownerSession),
        };
      });
    };

    // `webServer` is provided by the Host's web console; a Host that runs without one (some
    // desktop entry paths) would make `inject` throw. Catch it so the bridge log records the
    // missing service instead of leaving only the prove-load line behind.
    try {
    root.inject(['webServer'], (scoped) => {
      /**
       * The activation's teardown, assigned as soon as the heal interval exists. Declared outside
       * the `try` below because the `catch` runs it too, to hand back routes and timers when init
       * fails partway through.
       */
      let teardown: (() => void) | undefined;
      try {
      // One rescan at a time. DSH desktop hosts do not always re-emit `agent/created` for sessions
      // opened before the plugin loaded, so the registry is topped up at start and again whenever a
      // pet connects with no owner yet (issue #13). A rescan that finds an owner notifies the pet,
      // which is exactly the `ready` frame it is waiting for.
      let rescanning: Promise<void> | null = null;
      const rescan = (opts?: { silent?: boolean }): Promise<void> => {
        if (rescanning) return rescanning;
        rescanning = rescanExistingSessions(scoped, agents, logLine)
          .then(() => {
            const facts = agents.facts();
            // Bind the pet first when it is still waiting, then hand it the menu: a `ready` carries
            // the list too, so a pet that just connected ends up with both in one frame. A *silent*
            // rescan (one fired just to refresh an already-bound pet's menu) must not re-send
            // `ready` — that would duplicate the handshake the pet already completed.
            if (facts && hub?.connected && !opts?.silent) hub.notifyBound(facts);
            // A rescan that only *reads* DSH's list can change the menu without changing the owner
            // (the sixteen conversations that were never resumed). Without this push the pet would
            // keep the short list it was greeted with until it asked again — which is precisely the
            // state that made it aim at the wrong conversation.
            pushSessions();
          })
          .finally(() => { rescanning = null; });
        return rescanning;
      };
      /**
       * Prompts the pet may answer. Keyed by the id on `request`; an `answer` with the same id
       * resolves it, and every path that ends a prompt (answer, abort, TTL, desktop win) sends
       * `request-end` exactly once.
       *
       * The TTL matters: a prompt held forever would stall the turn on a pet the person may have
       * closed. In parallel mode the desktop card is already on screen, so expiry only withdraws
       * the pet's copy; in serial mode it hands the prompt back to the desktop answerer. The
       * pet's socket closing mid-wait does the same immediately — see `onClose` on the hub below.
       */
      const ASK_TTL_MS = resolveAskTtl(process.env.COOPANION_ASK_TTL_MS);
      const ASK_MODE = askModeSetting.mode;
      const pendingAsks = new Map<string, PendingAsk>();
      let warnedSignalSwap = false;

      /**
       * Release every prompt the pet is still holding. Called when the pet disconnects so a
       * closed or crashed pet does not leave the DSH turn waiting out the TTL.
       */
      const handBackPendingAsks = (reason: string): void => {
        if (pendingAsks.size === 0) return;
        log('info', `closing ${pendingAsks.size} pending prompt(s) on the pet: ${reason}`);
        for (const pending of [...pendingAsks.values()]) pending.close('cancelled');
      };

      /**
       * Offer one prompt to the pet and expose a single close path. `result` resolves with the
       * pet's validated answer, or `undefined` when the pet gave up (TTL, abort, disconnect, or a
       * desktop win withdrew it). Every exit sends `request-end` once and clears its timer.
       */
      const openAsk = <T>(
        kind: PromptKind,
        frame: Extract<HostFrame, { t: 'request' }>,
        signal: AbortSignal | undefined,
        session: string,
      ): OpenAsk<T> => {
        let settle!: (value: T | undefined) => void;
        const result = new Promise<T | undefined>((resolve) => { settle = resolve; });
        let closed = false;
        let timer: NodeJS.Timeout | undefined;
        // Capture the hub: a reconnect during the wait must not send the answer to a new pet.
        const petHub = hub;

        const finish = (value: T | undefined, outcome?: 'answered' | 'expired' | 'cancelled'): void => {
          if (closed) return;
          closed = true;
          pendingAsks.delete(frame.id);
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          if (outcome !== undefined) {
            try {
              petHub?.send({ t: 'request-end', id: frame.id, outcome });
            } catch {
              // A closing socket must not leave the prompt unresolved.
            }
          }
          settle(value);
        };
        const onAbort = (): void => finish(undefined, 'cancelled');
        const close = (outcome: 'expired' | 'cancelled'): void => finish(undefined, outcome);

        if (signal?.aborted) {
          closed = true;
          settle(undefined);
          return { result, close };
        }

        timer = setTimeout(() => {
          log('info', `the pet did not answer ${kind} ${frame.id} for session ${session} within ${ASK_TTL_MS / 60_000} minutes; handing it back to the desktop`);
          finish(undefined, 'expired');
        }, ASK_TTL_MS);
        timer.unref?.();

        pendingAsks.set(frame.id, {
          kind,
          answer: (decision, answers) => {
            if (closed) return false;
            // A decision closes an approval, a non-empty batch closes a question; anything else
            // is a pet that misread the prompt, and leaving it open lets the pet try again.
            if (kind === 'approval') {
              if (decision !== 'allowed-once' && decision !== 'rejected' && decision !== 'cancelled') return false;
              finish(decision as unknown as T, 'answered');
              return true;
            }
            if (!Array.isArray(answers) || answers.length === 0) return false;
            finish(answers as unknown as T, 'answered');
            return true;
          },
          close,
        });
        signal?.addEventListener('abort', onAbort, { once: true });

        let sent = false;
        try {
          sent = petHub?.send(frame) === true;
        } catch {
          sent = false;
        }
        if (!sent) finish(undefined);
        return { result, close };
      };

      /**
       * Offer one prompt to the pet. In `parallel` mode the desktop answerer starts first (so its
       * card renders immediately) and the two answers race; the loser is withdrawn. In `serial`
       * mode — or when this DSH build will not let the request signal be replaced — the pet holds
       * the prompt alone until it answers or the TTL hands it back to the desktop.
       */
      const offerPrompt = async <T>(opts: {
        kind: PromptKind;
        frame: Extract<HostFrame, { t: 'request' }>;
        record: { signal?: AbortSignal };
        session: string;
        next: () => Promise<unknown>;
        adapter: DesktopAdapter<T>;
        onPetAnswer: (value: T) => void;
      }): Promise<unknown> => {
        const { kind, frame, record, session, next, adapter, onPetAnswer } = opts;
        const original = record.signal;

        const serial = async (): Promise<unknown> => {
          const pet = openAsk<T>(kind, frame, original, session);
          const value = await pet.result;
          if (value === undefined) return next();
          onPetAnswer(value);
          return adapter.fromPet(value);
        };

        if (ASK_MODE === 'serial') return serial();

        const swap = swapRequestSignal(record, original);
        if (swap === null) {
          if (!warnedSignalSwap) {
            warnedSignalSwap = true;
            log('warn', 'this DSH build does not let the bridge replace request.signal; offering prompts to the pet serially');
          }
          return serial();
        }

        // Start the desktop answerer first so its card renders immediately, then offer the same
        // prompt to the pet. Both may answer; racePetWithDesktop makes the first valid answer win.
        let desktop: Promise<unknown>;
        try {
          desktop = Promise.resolve(next());
        } catch (error) {
          desktop = Promise.reject(error);
        }
        const desktopSettled: Promise<DesktopSettled> = desktop.then(
          (value) => ({ kind: 'value' as const, value }),
          (error) => ({ kind: 'error' as const, error }),
        );
        // The gateway reads request.signal asynchronously after next(); keep the derived signal
        // in place until the desktop chain settles so a pet-first answer can withdraw the card.
        void desktopSettled.then(() => swap.restore());

        const pet = openAsk<T>(kind, frame, original, session);
        const wrapped: DesktopAdapter<T> = {
          isAnswer: (value) => adapter.isAnswer(value),
          fromPet: (value) => {
            onPetAnswer(value);
            return adapter.fromPet(value);
          },
          fromDesktop: (settled) => adapter.fromDesktop(settled),
        };
        return racePetWithDesktop(pet, desktopSettled, wrapped, () => {
          swap.abort(new Error('the pet answered the prompt'));
        });
      };

      const pet = new PetHub({
        onClose: () => handBackPendingAsks('pet disconnected'),
        welcome: () => {
          const facts = agents.facts();
          if (!facts) {
            debug('welcome-null', {
              liveCount: agents.liveSize,
              ownerSession: agents.ownerSession,
              isPinned: agents.isPinned,
            });
            // The pet is waiting: look again for sessions the Host opened before this plugin loaded.
            void rescan();
            return null;
          }
          knownCwd = facts.cwd || knownCwd;
          debug('welcome-ok', facts);
          // Rescan even when an owner already exists: the registry that greeted the pet may have
          // been filled before `sessions`/`workspaceRegistry` were injected, leaving it with only the
          // live conversation. Silent, so it refreshes the menu without a second `ready`.
          void rescan({ silent: true });
          // The first frame a pet ever sees also names every open conversation, so it starts out
          // knowing where it is speaking and what else it could speak into.
          return { ...facts, sessions: agents.listSessions(), pinned: agents.isPinned };
        },
        say: async (text, from, target) => {
          const body = text.trim();
          if (!body) return { reason: 'empty message', code: 'empty' as const };
          if (carriesBridgePrefix(body)) {
            return { reason: 'this line already carries the bridge\'s prefix, so a second one would be nested around it', code: 'nested-prefix' as const };
          }
          if (!agents.forwarding) {
            return { reason: 'auto-forward disabled — open the forward toggle at /coopanion/forward (POST {on:true}) or flip it in the pet panel', code: 'forwarding-off' as const };
          }
          // Re-read the live list on every say. The owner the registry holds was chosen from events
          // that may never have arrived (DSH is silent on a plain tab switch), so this is the one
          // place where what we are about to do is checked against what is actually open.
          const sessions = agents.listSessions();
          const known = new Set(sessions.filter((session) => !session.subagent).map((session) => session.id));
          const ownerSession = agents.ownerSession;
          // A named conversation is an instruction, not a hint: deliver there or refuse. Falling
          // back to the owner here is exactly how a person's line lands in another conversation.
          if (target !== undefined) {
            if (!known.has(target)) {
              debug('say-refused-stale-target', { target, ownerSession, liveCount: known.size });
              return {
                reason: `conversation ${target} is no longer open (it was archived, disposed, or was a subagent); pick one of the open conversations before speaking`,
                code: 'stale-session' as const,
                session: ownerSession,
                sessions,
                pinned: agents.isPinned,
              };
            }
            // A conversation DSH lists but this process holds no Agent for is still a conversation
            // the person can be looking at — the sidebar's sixteen versus the two resumed ones. Take
            // it into the live map now, which is also DSH's own on-demand behaviour: the Agent is
            // attached when something is first said there. Refusing here instead would leave the pet
            // able to *see* the sixteenth conversation and unable to *reach* it.
            if (agents.liveGet(target) === undefined) {
              const attached = await attachSession(scoped, agents, target, logLine);
              if (!attached) {
                debug('say-attach-failed', { target, ownerSession });
                return {
                  reason: `conversation ${target} is listed by DSH but could not be opened to speak into; pick another one`,
                  code: 'cannot-deliver' as const,
                  session: ownerSession,
                  sessions,
                  pinned: agents.isPinned,
                };
              }
            }
            // Re-read the owner: attaching an Agent makes it the newest conversation, so it may
            // already own the registry by the time we get here — and `forceOwner` reports false for
            // "already the owner", which is not a failure.
            const nowOwner = agents.ownerSession;
            if (target !== nowOwner && !agents.forceOwner(target)) {
              return {
                reason: `conversation ${target} could not be made the owner; pick it again`,
                code: 'stale-session' as const,
                session: nowOwner,
                sessions,
                pinned: agents.isPinned,
              };
            }
            if (target !== ownerSession) {
              // The owner really moved: tell the pet, so its panel and its next target agree.
              const facts = agents.facts();
              if (facts && hub?.connected) hub.notifyBound(facts);
            }
          }
          const agent = agents.owner;
          if (!agent) {
            debug('say-refused-no-owner', {
              liveCount: agents.liveSize,
              ownerSession,
              isPinned: agents.isPinned,
              forwarding: agents.forwarding,
            });
            return {
              reason: 'no conversation is open on the DSH side; create one before speaking',
              code: 'no-session' as const,
              session: null,
              sessions,
              pinned: agents.isPinned,
            };
          }
          // A running turn reads `next-step` (steer) on its very next step, while `followup` waits
          // in the next-turn queue until the turn ends — so an urgent "stop editing files" would
          // only arrive after the damage was done. Steer into the open turn when there is one;
          // an idle agent still gets a plain followup (issue #25).
          const running = (agent as { status?: unknown }).status === 'running';
          const deliver = running && typeof agent.steer === 'function' ? agent.steer : agent.followup;
          if (typeof deliver !== 'function') {
            return { reason: 'this DSH build cannot accept a message here', code: 'cannot-deliver' as const, session: ownerSession, sessions };
          }
          const delivered = agents.ownerSession;
          try {
            await resolveFactory();
            deliver.call(agent, buildUserMessage(`${from}（通过桌宠）说：${body}`, userTemplate));
            return null;
          } catch (err) {
            debug('say-failed', { session: delivered, error: (err as Error).message });
            return { reason: `DSH refused the message: ${(err as Error).message}`, code: 'host-error' as const, session: delivered, sessions };
          }
        },
        pick: async (session) => {
          const id = String(session);
          // The pet may be picking a row it read off the list that this process has no Agent for
          // yet. Open it first, exactly as `say` does — a menu the pet cannot select from is the
          // same lie as a list that hides half the conversations.
          if (agents.liveGet(id) === undefined && !(await attachSession(scoped, agents, id, logLine))) {
            return 'no such open conversation';
          }
          return agents.setOwner(id) ? null : 'no such open conversation';
        },
        listSessions: () => ({ sessions: agents.listSessions(), pinned: agents.isPinned, owner: agents.ownerSession }),
        unpin: () => {
          agents.clearPin();
          return null;
        },
        createSession: async (workspace) => {
          // The Session Controller is the same in-process path the settings window's Remote call
          // takes, so a session made here is a first-class one: published in DSH's sidebar and
          // announced as `agent/created`, which is what moves the owner onto it.
          const controller = scoped.get('sessionController') as SessionCommandsLike | undefined;
          const registry = scoped.get('workspaceRegistry') as { list?(): WorkspaceLike[] } | undefined;
          const workspaces = registry?.list?.() ?? [];
          const facts = agents.facts();
          if (facts?.cwd) knownCwd = facts.cwd;
          debug('create-session', {
            hasController: Boolean(controller?.commands?.create),
            workspaces: workspaces.map((entry) => entry.id),
            requested: workspace ?? null,
            ownerSession: agents.ownerSession,
            knownCwd,
          });
          const before = agents.ownerSession;
          const outcome = await createConversation(controller, workspaces, before, knownCwd, workspace ?? null);
          if ('reason' in outcome) {
            // `create` publishes the Session before it attaches it to a Workspace, so an attach
            // failure leaves a live conversation behind. The pet is bound to it either way; telling
            // it the creation failed would send it looking for a session that already exists.
            const after = agents.ownerSession;
            if (after !== null && after !== before) {
              log('warn', `created ${after} but DSH could not attach it: ${outcome.reason}`);
              return { session: after };
            }
            // Nothing was created. Log the reason here too: the pet can only show it in a bubble,
            // and whoever debugs this needs the exact words in the Host log.
            log('warn', `could not create a conversation: ${outcome.reason}`);
          }
          return outcome;
        },
        listWorkspaces: () => workspaceRows(),
        answer: (id, decision, answers) => {
          const entry = pendingAsks.get(id);
          return entry ? entry.answer(decision, answers) : false;
        },
        log,
      });
      hub = pet;

      /** The session a DSH agent belongs to, in the shape this Host build uses. */
      const sessionOf = (agent: unknown): string => {
        const session = (agent as { session?: { id?: unknown } } | undefined)?.session;
        return typeof session?.id === 'string' ? session.id : '';
      };

      /**
       * `approval/request` is a waterfall: returning a decision claims the prompt, returning
       * `next()` passes it to the desktop answerer. Only the pet speaking into the owning
       * conversation may claim it — a subagent's prompt still belongs to the person.
       *
       * `prepend` lets the bridge decide whether the desktop card is shown alongside the pet
       * (parallel, default) or only after the pet is done (serial). `global` keeps a plugin reload
       * from leaving a second listener behind.
       */
      root.on('approval/request', (async (request: unknown, next: () => Promise<unknown>) => {
        let nextCalled = false;
        const callNext = (): Promise<unknown> => {
          nextCalled = true;
          return next();
        };
        try {
          if (!petTakesAnswers()) return callNext();
          const record = (request ?? {}) as {
            agent?: unknown;
            toolName?: unknown;
            reason?: unknown;
            displayReason?: unknown;
            signal?: AbortSignal;
          };
          const session = sessionOf(record.agent);
          if (!session || session !== agents.ownerSession) return callNext();
          const tool = typeof record.toolName === 'string' && record.toolName ? record.toolName : 'tool';
          const reason = typeof record.reason === 'string' && record.reason
            ? record.reason
            : typeof record.displayReason === 'string' ? record.displayReason : '';
          return await offerPrompt<ApprovalDecision>({
            kind: 'approval',
            frame: {
              t: 'request',
              id: randomUUID(),
              kind: 'approval',
              tool: tool.slice(0, 200),
              reason: reason.slice(0, 2000),
            },
            record,
            session,
            next: callNext,
            adapter: approvalAdapter,
            onPetAnswer: (decision) => log('info', `the pet answered approval for ${tool} on ${session}: ${decision}`),
          });
        } catch (err) {
          log('warn', `could not offer an approval to the pet: ${(err as Error).message}`);
          // In parallel mode next() may already have been consumed; calling it again throws
          // "next() called multiple times". DSH normalizes a thrown answerer to 'unavailable'.
          if (!nextCalled) return callNext();
          return 'unavailable';
        }
      }) as never, { global: true, prepend: true } as never);

      /**
       * `user-questions/request` is the same waterfall for `ask_user_question` cards. The labels
       * travel with the request so the pet answers with the option the person actually saw, not
       * with an index that could drift between the two sides.
       */
      root.on('user-questions/request', (async (request: unknown, next: () => Promise<unknown>) => {
        let nextCalled = false;
        const callNext = (): Promise<unknown> => {
          nextCalled = true;
          return next();
        };
        try {
          if (!petTakesAnswers()) return callNext();
          const record = (request ?? {}) as { agent?: unknown; questions?: unknown; signal?: AbortSignal };
          const session = sessionOf(record.agent);
          if (!session || session !== agents.ownerSession) return callNext();
          const questions = Array.isArray(record.questions) ? record.questions : [];
          const offered = questions.slice(0, 8).flatMap((raw) => {
            const row = (raw ?? {}) as {
              id?: unknown;
              question?: unknown;
              detail?: unknown;
              header?: unknown;
              options?: unknown;
              multiSelect?: unknown;
            };
            if (typeof row.id !== 'string' || row.id === '') return [];
            const options = Array.isArray(row.options)
              ? row.options.slice(0, 12).flatMap((choice) => {
                  const option = (choice ?? {}) as { label?: unknown; description?: unknown };
                  if (typeof option.label !== 'string' || option.label === '') return [];
                  return [{
                    label: option.label.slice(0, 200),
                    ...(typeof option.description === 'string' && option.description
                      ? { description: option.description.slice(0, 300) }
                      : {}),
                  }];
                })
              : undefined;
            return [{
              id: row.id.slice(0, 64),
              question: typeof row.question === 'string' ? row.question.slice(0, 500) : '',
              ...(typeof row.detail === 'string' && row.detail ? { detail: row.detail.slice(0, 1000) } : {}),
              ...(typeof row.header === 'string' && row.header ? { header: row.header.slice(0, 100) } : {}),
              ...(options && options.length > 0 ? { options } : {}),
              ...(typeof row.multiSelect === 'boolean' ? { multiSelect: row.multiSelect } : {}),
            }];
          });
          if (offered.length === 0) return callNext();
          return await offerPrompt<QuestionAnswer[]>({
            kind: 'question',
            frame: {
              t: 'request',
              id: randomUUID(),
              kind: 'question',
              questions: offered,
            },
            record,
            session,
            next: callNext,
            adapter: questionAdapter,
            onPetAnswer: (answers) => log('info', `the pet answered ${answers.length} question(s) on ${session}`),
          });
        } catch (err) {
          log('warn', `could not offer a question to the pet: ${(err as Error).message}`);
          if (!nextCalled) return callNext();
          throw err;
        }
      }) as never, { global: true, prepend: true } as never);

      /** 最近一次后台检查更新的结果；用于 /coopanion/status 和 WebSocket 通知。 */
      let lastCheck: CheckUpdateResult | null = null;
      /** 上一次已经通知过 pet 的版本号，避免同一个新版本反复通知。 */
      let lastNotifiedVersion: string | null = null;

      /**
       * Claim the pet's upgrade route, and keep it claimed.
       *
       * A DSH desktop hot reload can leave the previous instance holding the path: the duplicate
       * registration throws and both instances then drop it, after which the pet's upgrade dies as
       * a silently destroyed socket. So take over a route this instance does not own, and re-claim
       * it if it disappears later.
       */
      // The Host's `registerUpgrade` stores `{ ...route, handler: wrapped }` — a copy, so comparing
      // object identity always says "not mine" and the heal loop re-claims every 5s (two warn lines
      // each time; ~35k lines a day, issue #8). A marker copied along with the row tells the truth.
      const UPGRADE_OWNER = `coopanion-${Math.random().toString(36).slice(2)}`;
      // 0.3.0's `WebUpgradeRoute` defaults `auth` to `required`, so the pet's upgrade was answered
      // with a 401 and never reached the handler. It is Host-local, so it is declared anonymous.
      const upgradeRoute = { path: PET_PATH, auth: 'anonymous' as const, handler: allowed(pet.upgrade), owner: UPGRADE_OWNER };
      const upgradeTable = (): Map<string, unknown> | null => {
        const table = (scoped.webServer as { upgrades?: unknown }).upgrades;
        return table instanceof Map ? table : null;
      };
      const ownsRow = (row: unknown): boolean => (row as { owner?: string } | undefined)?.owner === UPGRADE_OWNER;
      const holdsUpgrade = (): boolean => {
        const table = upgradeTable();
        return table === null ? true : ownsRow(table.get(PET_PATH));
      };
      const claimUpgrade = (): (() => void) | null => {
        const table = upgradeTable();
        if (table !== null && table.has(PET_PATH) && !ownsRow(table.get(PET_PATH))) {
          try {
            table.delete(PET_PATH);
            log('warn', `took over a stale upgrade route ${PET_PATH}`);
          } catch {
            // a table that refuses deletion still lets registerUpgrade report the conflict
          }
        }
        try {
          return scoped.webServer!.registerUpgrade(upgradeRoute);
        } catch (err) {
          log('warn', `upgrade route ${PET_PATH} not claimed: ${(err as Error).message}`);
          return null;
        }
      };
      /**
       * What this activation must hand back when it ends: every route it added, the heal interval,
       * the claimed upgrade route, and the pet socket.
       *
       * The Host's route table is process-global: `register()` returns the only handle that removes
       * a row, and it throws on a duplicate `(kind, path)`. Without these disposers a reload — an
       * update, a disable/enable, a crash-recovery restart — collides on the first path it re-adds,
       * leaves the new activation half-applied, and takes the pet's routes with it.
       *
       * The effect is registered *before* the first route so a failure partway through init still
       * has a teardown to run. The cleanup used to be registered after every registration instead,
       * which is how a failed init left the heal interval alive on a dead `scoped` context — and
       * the first tick after that killed the whole Host process.
       */
      const routeDisposers: Array<() => void> = [];
      /** Read by {@link teardown}; the background update scheduler assigns it later. */
      let autoTimer: NodeJS.Timeout | null = null;
      let tornDown = false;
      scoped.effect(() => () => teardown?.());
      /** Register a route and keep the Host's disposer, so {@link teardown} can release the path. */
      const addRoute = (route: Parameters<NonNullable<DshContext['webServer']>['register']>[0]): void => {
        // `WebRoute.auth` also defaults to `required` in 0.3.0, which turned the panel routes, the
        // session list and the update check into 401s for anything without a browser cookie. They
        // are Host-local endpoints, so they are registered anonymous.
        routeDisposers.push(scoped.webServer!.register({ auth: 'anonymous', ...route }));
      };

      let disposeUpgrade = claimUpgrade();
      const healRoutes = setInterval(() => {
        try {
          if (holdsUpgrade()) return;
          log('warn', `upgrade route ${PET_PATH} went missing, re-claiming`);
          disposeUpgrade = claimUpgrade();
        } catch (err) {
          // A tick that cannot read the web server belongs to an activation that is already gone.
          // dsh-app-boot treats an uncaught exception as fatal, so an interval that outlived its
          // context used to take the Host down with it instead of simply stopping.
          clearInterval(healRoutes);
          log('warn', `upgrade route healing stopped: ${(err as Error).message}`);
        }
      }, 5000);
      healRoutes.unref?.();
      teardown = (): void => {
        if (tornDown) return;
        tornDown = true;
        clearInterval(healRoutes);
        disposeUpgrade?.();
        disposeUpgrade = null;
        // Reverse registration order: the routes leave the way they arrived.
        for (const dispose of routeDisposers.splice(0).reverse()) {
          try {
            dispose();
          } catch {
            // the Host already dropped the row; there is nothing left to release
          }
        }
        pet.close();
        hub = null;
        if (autoTimer) {
          clearTimeout(autoTimer);
          autoTimer = null;
        }
      };

      /** GET — 自更新页面 HTML 界面；POST — 兼容路由，走 performUpdate。 */
      addRoute({
        kind: 'exact',
        path: '/coopanion/update',
        handler: async (req, res) => {
          if (req.method === 'GET') {
            const cur = currentVersion();
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            res.end(buildUpdatePage(cur));
            return;
          }
          if (req.method === 'POST') {
            await handleDoUpdate(res);
            return;
          }
          res.writeHead(405, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'use GET for the UI or POST for the update' }));
        },
      });
      /** POST — 实际执行自更新；UI 和脚本都调这个。 */
      addRoute({
        kind: 'exact',
        path: '/coopanion/do-update',
        handler: async (_req, res) => { await handleDoUpdate(res); },
      });

      /** 抽出来避免两条 POST 路由重复同样的写头 + performUpdate。 */
      async function handleDoUpdate(res: DshResponse): Promise<void> {
        const result = await performUpdate();
        res.writeHead(result.ok ? 200 : 500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(result));
        if (result.ok) {
          log('info', `self-updated ${result.from} -> ${result.to}; restart DSH to load new dist/index.cjs`);
          // 更新完了，版本同步掉
          lastNotifiedVersion = result.to ?? null;
        } else {
          log('warn', `self-update failed: ${result.error}`);
        }
      }

      // A read-only view for the pet page and for hand-checking the bridge without a socket.
      addRoute({
        kind: 'exact',
        path: '/coopanion/status',
        handler: (req, res) => {
          // The Host's listening port changes every desktop launch; capture it from the first
          // request's Host header when the web-server wrapper does not expose an address().
          if (capturedHost === null) {
            capturedHost = typeof req.headers.host === 'string' ? req.headers.host : null;
            if (capturedHost) logLine('listening-address', { host: capturedHost, source: 'request-host' });
          }
          const facts = agents.facts();
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify({
            ok: true,
            v: PROTOCOL_VERSION,
            pluginVersion: currentVersion(),
            pet: pet.connected,
            bound: pet.boundState,
            route: holdsUpgrade(),
            pid: process.pid,
            session: facts?.session ?? null,
            forwarding: agents.forwarding,
            askMode: ASK_MODE,
            updateInfo: lastCheck ? {
              hasUpdate: lastCheck.hasUpdate,
              current: lastCheck.current,
              latest: lastCheck.latest,
              releaseUrl: lastCheck.releaseUrl,
              releaseName: lastCheck.releaseName,
              checkedAt: new Date().toISOString(),
            } : null,
            updateUrl: '/coopanion/update',
          }));
        },
      });
      /**
       * Toggle auto-forward on/off. When the pet is connected it also gets a notice so it knows
       * the gate has moved — honest epistemology: state changes announce themselves.
       */
      addRoute({
        kind: 'exact',
        path: '/coopanion/forward',
        handler: (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'use POST' }));
            return;
          }
          let target: boolean | undefined;
          try {
            if (req.headers['content-length']) {
              // Best-effort — a plain fetch() without JSON body still gives us undefined here.
            }
          } catch { /* ignore */ }
          // Default behaviour: if the caller sent no body, just flip. {on: true/false} wins.
          let body = '';
          req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
          req.on('end', () => {
            try {
              if (body) {
                const parsed = JSON.parse(body) as { on?: unknown };
                if (typeof parsed.on === 'boolean') target = parsed.on;
              }
            } catch { /* malformed body → flip */ }
            const next = agents.toggleForward(target);
            writeForwardState(next);
            // 告诉桌宠状态变了
            hub?.send({ t: 'notice', kind: 'forward-toggle', text: next ? '自动递送已开启' : '自动递送已关闭' });
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            res.end(JSON.stringify({ ok: true, forwarding: next }));
          });
        },
      });
      /**
       * List every live session so the pet can offer an explicit picker. DSH stays silent when a
       * person merely switches tabs (no session/event, no agent/created for already-open ones),
       * so passive auto-follow cannot see silent navigation — the picker replaces mind-reading.
       */
      addRoute({
        kind: 'exact',
        path: '/coopanion/sessions',
        handler: async (_req, res) => {
          // Answer from a fresh scan, not the cache filled at apply time. The registry that greets a
          // newly loaded plugin can be nearly empty (services inject after apply), so serving it
          // as-is is how the panel ended up showing one conversation out of many.
          try { await rescan(); } catch { /* serve the cache if the scan fails */ }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify({
            ok: true,
            sessions: agents.listSessions(),
            pinned: agents.isPinned,
          }));
        },
      });
      /**
       * Explicitly move the owner to a session. Body `{id, pin?}`: pin defaults to true — an
       * explicit human choice outranks auto-follow until they pick another one (or unpin via
       * `{id, pin:false}`, which moves without pinning). Refuses sessions that are not live or
       * are subagents; the pet shows the refusal instead of guessing.
       */
      addRoute({
        kind: 'exact',
        path: '/coopanion/owner',
        handler: (req, res) => {
          if (req.method !== 'POST') {
            res.writeHead(405, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'use POST' }));
            return;
          }
          let body = '';
          req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
          req.on('end', () => {
            let id: unknown;
            let pin = true;
            try {
              const parsed = JSON.parse(body) as { id?: unknown; pin?: unknown };
              id = parsed.id;
              if (typeof parsed.pin === 'boolean') pin = parsed.pin;
            } catch { /* malformed → id stays undefined */ }
            if (typeof id !== 'string' || !id) {
              res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'body must be {"id":"<session-id>","pin":true|false}' }));
              return;
            }
            let moved: boolean;
            if (pin) {
              moved = agents.setOwner(id);
            } else if (id === agents.ownerSession) {
              // Already the owner: `pin:false` means "unpin", but forceOwner treats a same-id move
              // as a no-op and refuses. Clear the pin directly so the HTTP API can undo a pin on the
              // current conversation without having to bounce through another one first (issue #20).
              agents.clearPin();
              moved = true;
            } else {
              moved = agents.forceOwner(id);
            }
            if (!moved) {
              res.writeHead(409, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({
                ok: false,
                error: 'session is not live, is a subagent, or is already the owner',
                id,
                pinned: agents.isPinned,
                owner: agents.ownerSession,
              }));
              return;
            }
            const facts = agents.facts();
            // 告诉桌宠 owner 变了，它的面板立刻跟上
            if (facts && hub && hub.connected) hub.notifyBound(facts);
            debug('owner-switched', { id, pin, owner: agents.ownerSession });
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            res.end(JSON.stringify({ ok: true, session: facts?.session ?? id, pinned: agents.isPinned }));
          });
        },
      });
      // Check if a newer release is available on GitHub. Caches result for status + auto-notice.
      addRoute({
        kind: 'exact',
        path: '/coopanion/check-update',
        handler: async (_req, res) => {
          const result = await checkUpdate();
          lastCheck = result;
          // 通知连接着的桌宠：有新版本啦
          if (result.ok && result.hasUpdate && result.latest !== lastNotifiedVersion) {
            if (hub?.connected) {
              hub.send({
                t: 'notice',
                kind: 'update-available',
                text: `Coopanion Connector 有新版本 v${result.latest}，当前 v${result.current}。访问 /coopanion/update 查看。`,
              });
            }
            lastNotifiedVersion = result.latest;
          }
          res.writeHead(result.ok ? 200 : 502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify(result));
        },
      });

      // 后台定时检查：Host 起来 30s 后第一次跑，之后每 30 min 一次。
      // 默认关闭，设 AUTO_UPDATE_CHECK=1 才启动 — 用户没显式授权的情况下不主动连 GitHub。
      const schedule = (): void => {
        autoTimer = setTimeout(async () => {
          try {
            const result = await checkUpdate();
            lastCheck = result;
            if (result.ok && result.hasUpdate && result.latest !== lastNotifiedVersion) {
              if (hub?.connected) {
                hub.send({
                  t: 'notice',
                  kind: 'update-available',
                  text: `Coopanion Connector 有新版本 v${result.latest}，当前 v${result.current}。访问 /coopanion/update 查看更新介绍并更新。`,
                });
              }
              lastNotifiedVersion = result.latest;
            }
          } catch (err) {
            log('warn', `background update check failed: ${(err as Error).message}`);
          } finally {
            autoTimer = setTimeout(schedule, AUTO_CHECK_INTERVAL_MS);
            autoTimer.unref?.();
          }
        }, AUTO_CHECK_INITIAL_DELAY_MS);
        autoTimer.unref?.();
      };
      if (AUTO_CHECK_ENABLED) schedule();

      log('info', `bridge listening on ${PET_PATH}`);
      const listening = probeListeningAddress(scoped.webServer);
      logLine('routes-registered', { petPath: PET_PATH, address: listening });
      debug('apply-done', { petPath: PET_PATH, hasWebServer: true });
      // Conversations opened before the plugin loaded may never re-emit `agent/created` on
      // desktop hosts, which leaves the registry empty and the pet stuck on "no conversation".
      // Probe the Session Controller for whatever enumeration DSH exposes and register the ones
      // we can actually speak into. This is best-effort: an unknown shape is a no-op.
      void rescan();
      } catch (err) {
        // Log but do not rethrow: a partial route registration is better than taking the whole
        // plugin (and the Host's activation) down. The `webserver-init-failed` line is the trace.
        // Hand back whatever this activation did manage to add before it failed, so a retry — or
        // the next reload — starts against a clean route table instead of colliding with the
        // leftovers of a half-applied init.
        teardown?.();
        logLine('webserver-init-failed', { error: (err as Error).message });
      }
    });
    } catch (err) {
      logLine('webserver-missing', { error: (err as Error).message });
    }

    root.effect(() => () => {
      pending.length = 0;
    });

    // DSH announces a conversation becoming visible with its whole summary — the same rows its
    // sidebar draws from. Subscribing keeps the pet's menu current without re-reading the list: it
    // is how a conversation opened *after* startup joins the menu the pet already holds.
    //
    // Best-effort like the rest of this file: a Host that never emits this simply keeps the list it
    // read at startup, which is still every conversation that existed then.
    root.on('api-session/added', ((summary: { sessionId?: unknown; cwd?: unknown; running?: unknown; parentSessionId?: unknown; origin?: unknown; agentAvailable?: unknown; projections?: { values?: { title?: unknown } } }) => {
      const id = String(summary?.sessionId ?? '');
      if (!id) return;
      // A subagent is never a target and never a menu entry: it belongs to the conversation that
      // started it, and offering it would let the pet aim at someone else's work.
      if (String(summary.parentSessionId ?? '') !== '' || summary.origin === 'subagent') return;
      if (summary.agentAvailable === true) return;  // an `agent/created` covers this path
      const title = summary.projections?.values?.title;
      if (agents.noteListedOne(id, {
        cwd: typeof summary.cwd === 'string' ? summary.cwd : '',
        title: typeof title === 'string' ? title : '',
        running: summary.running === true,
      })) {
        pushSessions();
      }
    }) as never);

    root.on('api-session/removed', ((sessionId: unknown) => {
      if (agents.forgetListed(String(sessionId ?? ''))) pushSessions();
    }) as never);

    root.on('agent/created', ((payload: CreatedPayload) => {
      const agent = payload?.agent;
      const id = agent?.session?.id;
      if (!agent || !id) {
        // Always-on: this is the single most diagnostic line for the "no conversation is open"
        // bug. If the desktop Host fires `agent/created` with a shape our CreatedPayload does
        // not match, the raw payload here tells us exactly what to adapt to.
        logLine('agent-created-skipped', {
          hasAgent: Boolean(agent),
          sessionId: agent?.session?.id ?? null,
          sessionKeys: agent ? Object.keys(agent as object) : null,
          rawPayload: safeStringify(payload),
        });
        return;
      }
      debug('agent-created', {
        id: String(id),
        isSubagent: agent.session?.header?.parentSession || agent.session?.header?.origin === 'subagent',
        hasFollowup: typeof agent.followup === 'function',
        hasInject: typeof agent.inject === 'function',
      });
      // 子代理判断已在 AgentRegistry.add 内部处理（isSubagent），这里不再重复
      knownCwd = agent.session?.header?.cwd ?? knownCwd;
      agents.add(String(id), agent as never);
      // If the pet is waiting (connected but no session yet), give it a late `ready` now.
      const facts = agents.facts();
      if (facts && hub && hub.connected) hub.notifyBound(facts);
      // Also tell it what else is open: a new conversation changes the menu, not just the target.
      pushSessions();
    }) as never);

    root.on('session/disposed', ((session: { id?: string }) => {
      const id = session?.id;
      debug('session-disposed', { id: String(id ?? ''), wasOwner: Boolean(id && agents.ownerSession === id) });
      const wasOwner = id && agents.ownerSession === id;
      if (id) agents.remove(String(id));
      // If the disposed session was the owner, the pet may need re-binding or unbinding.
      if (wasOwner && hub && hub.connected) {
        const facts = agents.facts();
        if (facts) hub.notifyBound(facts);    // a new owner is available
        else hub.notifyUnbound();              // no owner left
      }
      // A conversation disappearing changes the list even when it was not the owner — a pet
      // holding it as its target would otherwise never learn it is gone.
      pushSessions();
    }) as never);

    root.on('session/event', ((session: { id?: string }, event: SessionEventLike) => {
      const id = String(session?.id ?? '');
      if (!id) return;
      const data = (event?.data ?? {}) as Record<string, unknown>;
      // 缓存 model：DSH 每次请求都会发 request/header，里面含 config.model
      if (event?.type === 'request/header') {
        const model = (data.header as { config?: { model?: unknown } })?.config?.model;
        if (typeof model === 'string' && model) agents.rememberModel(id, model);
        // 即便这个 session 不是 owner，也缓存一下，切过来时能直接读到
        return;
      }
      // 缓存标题：DSH 在会话被起名时（第一条用户消息之后）追加一条 session/title，
      // 标题只存在于日志里、不在 header 里。同样不限于 owner —— 桌宠要能认出每一个开着的会话。
      if (event?.type === 'session/title') {
        const title = typeof data.title === 'string' ? data.title : '';
        agents.rememberTitle(id, title);
        // 名字变了就是菜单变了：让桌宠手里的那份清单跟着更新，而不是等它下次自己问。
        pushSessions();
        return;
      }
      // 记下轮次的开合：`agent.status` 读不到时，「这个会话是不是在跑」就靠它兜底。
      // 顺手在轮次起止时推一次清单 —— 「正在运行」这个状态正是桌宠最需要及时知道的东西，
      // 否则它只能靠下次自己问，而那时候事情早就过去了。
      if (event?.type === 'turn/start' || event?.type === 'turn/end') {
        agents.noteTurnEvent(id, event);
        pushSessions();
      }
      debug('session-event', { type: event?.type, id, ownerSession: agents.ownerSession, liveCount: agents.liveSize });
      // Auto-follow：只对**人真的动手**的事件生效（用户说话、答复审批），并且必须开着开关。
      // 模型的输出（assistant/message、turn/start、turn/end、tool/call）刻意不算：模型在哪干活
      // 不等于人在哪看。桌宠刚指名把话交给 A，我在 B 里继续回了几条，owner 就跟着 B 走、pin 也被
      // 清掉 —— 那正是「默认送到这里」标错、下一句发错会话的成因。人的动作仍然比 pin 强：
      // 那是一个人当场表达的位置，所以 forceOwner 照旧会清 pin，让标记不会悄悄跟着挪到别的会话。
      if (autoFollowEnabled() && agents.ownerSession !== id && isPersonActionEvent(event)) {
        const agent = agents.liveGet(id);
        debug('auto-follow-check', { id, agentKnown: Boolean(agent), isSubagent: agent ? agents.isSubagent(agent) : null, pinned: agents.isPinned });
        if (agent && !agents.isSubagent(agent)) {
          const wasPinned = agents.isPinned;
          if (agents.forceOwner(id)) {
            debug('auto-follow-moved', { newOwner: id, wasPinned });
            const facts = agents.facts();
            if (facts && hub?.connected) hub.notifyBound(facts);
          }
        }
      }
      // An approval is "a human must answer this", not owner-scoped output. With two sessions
      // waiting at once, filtering by owner silently dropped the other session's prompt until a
      // person answered it — and `approval/asked` never moves the owner, so it could not recover
      // on its own (issue #23). Forward every session's approval, and name the session on the
      // frame so the pet can tell them apart.
      if (event?.type === 'approval/asked') {
        // The `approval/request` waterfall only offers the prompt to the pet when this is the
        // owner session. Other sessions still need the plain notice, even when the pet can
        // answer (issue #23).
        if (petTakesAnswers() && id === agents.ownerSession) return;
        notify({
          t: 'approval',
          session: id,
          name: typeof data.toolName === 'string' ? data.toolName : 'tool',
          reason: typeof data.reason === 'string' ? data.reason : '',
        });
        return;
      }
      if (agents.ownerSession !== id) return;
      if (event?.type === 'user/message') {
        userTemplate = data.message ?? data;
        return;
      }
      if (event?.type === 'assistant/message') {
        const text = assistantText(data.message);
        if (text) notify({ t: 'reply', turn: Number(data.turn) || 0, text });
        return;
      }
      // The question the person is answering: send a `question` frame so a pet can remind them
      // without waking the bot, then close it with `question-end` once the answer comes back.
      // Only the owning session reaches this block; a subagent's call is never the pet's business.
      if (event?.type === 'tool/call' && data.name === 'ask_user_question') {
        // An answering pet is already offered the card by the `user-questions/request`
        // waterfall. Sending the reminder too would wake it twice for one decision.
        if (petTakesAnswers()) return;
        const callId = String(data.callId ?? data.toolCallId ?? '');
        if (callId) {
          askCallId = callId;
          notify({ t: 'question', text: questionTextOf(data.arguments), callId });
          return;
        }
      }
      if (event?.type === 'tool/result' && askCallId !== null) {
        const resultCallId = String(
          (data as { toolCallId?: unknown }).toolCallId
            ?? ((data.message as { toolCallId?: unknown } | undefined)?.toolCallId ?? ''),
        );
        if (resultCallId === askCallId) {
          notify({ t: 'question-end', callId: askCallId });
          askCallId = null;
          return;
        }
      }
      if (event?.type === 'tool/call') {
        const name = typeof data.name === 'string' ? data.name : 'tool';
        notify({ t: 'tool', name, detail: argumentNames(data.arguments) });
        return;
      }
      if (event?.type === 'approval/asked') {
        // Handled above, before the owner filter, so a non-owner session's prompt is not dropped.
        return;
      }
      const notice = noticeOf(id, event);
      if (!notice) return;
      const frame = notice.frame as { t: string; turn?: number; reason?: unknown };
      if (frame.t === 'turn-end') {
        // A turn that ends while a question is open means the answer path never reported back
        // (cancelled card, resumed session): stop the reminder instead of leaving it running.
        if (askCallId !== null) {
          notify({ t: 'question-end', callId: askCallId });
          askCallId = null;
        }
        notify({
          t: 'turn-end', turn: frame.turn ?? 0, reason: reasonText(frame.reason),
          ...occupancyOf(root, agents.liveGet(id)),
        });
      } else notify(frame as HostFrame);
    }) as never);
  },
};

/** Refuses a non-loopback Host, so a web page cannot reach the bridge through DNS rebinding.
 *
 * Also refuses any WebSocket upgrade that carries an `Origin` header — browsers always include
 * one when they open a WS, while native Node clients (the real pet) do not. This blocks CSWSH:
 * a malicious page cannot silently `new WebSocket("ws://127.0.0.1:<port>/coopanion/pet")` and
 * inject frames into the bridge. */
function allowed(next: (req: IncomingMessage, socket: Duplex, head: Buffer) => void) {
  return (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    // 浏览器发 WebSocket 必带 Origin，原生 Node 客户端不带：拒绝带 Origin 的连接
    if (req.headers.origin) {
      socket.destroy();
      return;
    }
    if (!LOOPBACK.test(req.headers.host ?? '')) {
      socket.destroy();
      return;
    }
    next(req, socket, head);
  };
}

/** Every text block of a message, joined; used to read back what was submitted. */
export function messageText(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (typeof block === 'object' && block !== null && typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : ''))
    .filter(Boolean)
    .join('\n');
}

/**
 * Returns the self-contained HTML page the Host serves at GET /coopanion/update.
 * Injects the currently running version; all other dynamic state (latest release,
 * notes, update status) is fetched client-side from the same Host.
 */
function buildUpdatePage(current: string): string {
  // NOTE: backticks below need escaping if any future change adds ${…} inside the JS string;
  // the two ${current} are intentional — evaluated at render time.
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Coopanion Connector · 自更新</title>
<style>
  :root { --bg:#0f172a; --panel:#1e293b; --text:#e2e8f0; --muted:#94a3b8; --accent:#0ea5e9; --accent-dim:#0284c7; --ok:#22c55e; --warn:#f59e0b; --err:#ef4444; --border:#334155; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system,Segoe UI,Roboto,sans-serif; background:var(--bg); color:var(--text); min-height:100vh; display:flex; flex-direction:column; }
  header { padding: 28px 24px 16px; border-bottom: 1px solid var(--border); }
  header h1 { margin:0 0 4px; font-size:20px; font-weight:600; }
  header .sub { color:var(--muted); font-size:13px; }
  main { flex:1; max-width:720px; margin:24px auto; padding: 0 24px; width:100%; }
  .card { background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:20px; margin-bottom:16px; }
  .hidden { display:none; }
  h2 { margin:0 0 8px; font-size:16px; font-weight:600; }
  .version-line { font-size:14px; color:var(--muted); margin-bottom:4px; }
  .version-line strong { color:var(--text); }
  .releasename { font-size:13px; color:var(--muted); margin:2px 0 12px; }
  .notes-box { background:var(--bg); border:1px solid var(--border); border-radius:8px; padding:12px; margin-top:8px; }
  .notes-box pre { margin:0; white-space:pre-wrap; font-family: ui-monospace,Menlo,monospace; font-size:13px; line-height:1.5; color:#cbd5e1; max-height:360px; overflow:auto; }
  .notes-box summary { cursor:pointer; color:var(--accent); font-size:13px; user-select:none; }
  .notes-box summary:hover { text-decoration:underline; }
  button { cursor:pointer; border:none; border-radius:8px; padding:10px 20px; font-size:14px; font-weight:500; transition: background .15s, transform .05s; }
  button.primary { background:var(--accent); color:white; }
  button.primary:hover { background:var(--accent-dim); }
  button.primary:active { transform: translateY(1px); }
  button.primary:disabled { opacity:.5; cursor:not-allowed; }
  button.ghost { background:transparent; border:1px solid var(--border); color:var(--text); }
  button.ghost:hover { background:rgba(255,255,255,.04); }
  a { color:var(--accent); text-decoration:none; }
  a:hover { text-decoration:underline; }
  .hint { color:var(--muted); font-size:12px; margin-top:10px; }
  .ok { border-color:rgba(34,197,94,.4); }
  .ok h2 { color:var(--ok); }
  .err h2 { color:var(--err); }
  .spinner { width:20px; height:20px; border:2px solid var(--border); border-top-color:var(--accent); border-radius:50%; animation:spin .8s linear infinite; margin-top:12px; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .mono { font-family: ui-monospace,Menlo,monospace; }
  .current-chip { display:inline-block; background:rgba(14,165,233,.15); color:var(--accent); padding:2px 8px; border-radius:6px; font-size:12px; font-weight:500; }
  footer { text-align:center; padding:16px; color:var(--muted); font-size:11px; border-top:1px solid var(--border); }
</style>
</head>
<body>
<header>
  <h1>🔄 Coopanion Connector 自更新</h1>
  <p class="sub">本地插件，自动从 GitHub Release 拉取新版本</p>
</header>
<main id="app">
  <section id="checking" class="card">正在检查更新…</section>
  <section id="uptodate" class="card ok hidden">
    <h2>已是最新版本 ✅</h2>
    <p class="version-line">当前 <span class="current-chip"></span>，GitHub Release 上暂无更新。</p>
    <p><a href="https://github.com/blacksunshy/coopanion-connector-dsh/releases" target="_blank" rel="noreferrer">查看所有 Release →</a></p>
  </section>
  <section id="available" class="card hidden">
    <h2>发现新版本 🎉</h2>
    <p class="version-line">当前 <strong>v<span id="curV">${current}</span></strong> → 最新 <strong>v<span id="latV"></span></strong></p>
    <p class="releasename" id="relName"></p>
    <div class="notes-box">
      <details open>
        <summary>📝 更新介绍</summary>
        <pre id="relNotes">加载中…</pre>
      </details>
    </div>
    <p><a id="relUrl" href="#" target="_blank" rel="noreferrer">在 GitHub Release 页面查看 →</a></p>
    <button id="updateBtn" class="primary">立即更新（下载并覆盖）</button>
    <p class="hint">更新完成后需要 <strong>重启 DSH</strong> 才能加载新版本。</p>
  </section>
  <section id="error" class="card err hidden">
    <h2>检查失败 ❌</h2>
    <p id="errMsg" class="mono"></p>
    <button class="ghost" onclick="check()">重试</button>
  </section>
  <section id="updating" class="card hidden">
    <h2>正在更新…</h2>
    <p>从 GitHub Release 下载源码包，覆盖本地 dist/ 和 package.json…</p>
    <div class="spinner"></div>
  </section>
  <section id="done" class="card ok hidden">
    <h2>更新完成 ✅</h2>
    <p><strong>v<span id="fromV"></span></strong> → <strong>v<span id="toV"></span></strong></p>
    <p><strong>请重启 DSH</strong> 让新版本生效。</p>
  </section>
</main>
<footer>Coopanion Connector 自更新 · Host 注入 v${current}</footer>
<script>
const $ = (id) => document.getElementById(id);
async function check() {
  show('checking');
  try {
    const r = await fetch('/coopanion/check-update', { cache: 'no-store' });
    const d = await r.json();
    if (!d.ok) {
      $('errMsg').textContent = d.error || '未知错误';
      show('error');
      return;
    }
    if (!d.hasUpdate) {
      $('uptodate').querySelector('.current-chip').textContent = 'v' + d.current;
      show('uptodate');
      return;
    }
    $('curV').textContent = d.current;
    $('latV').textContent = d.latest;
    $('relName').textContent = d.releaseName ? d.releaseName : '';
    $('relNotes').textContent = d.releaseNotes ? d.releaseNotes.trim() : '（该 Release 没有写更新说明）';
    $('relUrl').href = d.releaseUrl;
    show('available');
  } catch (e) {
    $('errMsg').textContent = String(e.message || e);
    show('error');
  }
}
async function doUpdate() {
  $('updateBtn').disabled = true;
  show('updating');
  try {
    const r = await fetch('/coopanion/do-update', { method: 'POST' });
    const d = await r.json();
    if (!d.ok) {
      $('errMsg').textContent = d.error || '更新失败';
      show('error');
      return;
    }
    $('fromV').textContent = d.from || '';
    $('toV').textContent = d.to || '';
    show('done');
  } catch (e) {
    $('errMsg').textContent = String(e.message || e);
    show('error');
  }
}
function show(id) {
  ['checking','uptodate','available','error','updating','done'].forEach(s => $(s).classList.toggle('hidden', s !== id));
}
window.addEventListener('DOMContentLoaded', () => {
  $('updateBtn').addEventListener('click', doUpdate);
  check();
});
</script>
</body>
</html>`;
}

/**
 * How much of the routed model's context one session has spent, when DSH can say both numbers.
 * Returns `{ used, size }` only when both are usable; otherwise an empty object so the consumer
 * keeps its old behaviour (no usage figure, no handover). Every access is guarded: DSH's
 * `tokenMeter` service and `session.requestContext()` are not part of this plugin's typed
 * surface, and a missing or reshaped API must never break the turn-end frame.
 *
 * Two figures exist and they are not interchangeable:
 *   1. `tokenMeter.contextPressure(session).projectedTokens` — what DSH itself weighs against the
 *      window when deciding to compact. It counts the prompt that will actually be sent.
 *   2. `tokenMeter.measure(session).totalTokens` — the raw transcript length, kept only for Hosts
 *      that have no `contextPressure`.
 * A proxied model folds history upstream, so the transcript can be far longer than the prompt:
 * issue #17 reported 1.36M "used" against a 1M window at a real 12.5%. A figure larger than the
 * window is therefore treated as unusable rather than as a full context, and the pet falls back
 * to its own turn count instead of throwing away a conversation that had barely started.
 */
function occupancyOf(host: { get(name: string): unknown }, agent: unknown): { used?: number; size?: number } {
  const meter = host.get('tokenMeter') as {
    measure?: (session: unknown) => { totalTokens?: number } | undefined;
    contextPressure?: (session: unknown) => { projectedTokens?: number } | undefined;
  } | undefined;
  const session = (agent as { session?: { requestContext?(): { contextWindow?: number } | undefined } } | null)?.session;
  if (!session) return {};
  const size = session.requestContext?.()?.contextWindow;
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return {};
  const usable = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;
  let used: number | undefined;
  try {
    if (typeof meter?.contextPressure === 'function') {
      const projected = meter.contextPressure(session)?.projectedTokens;
      used = usable(projected) ? projected : undefined;
    } else if (typeof meter?.measure === 'function') {
      const measured = meter.measure(session)?.totalTokens;
      used = usable(measured) ? measured : undefined;
    }
  } catch { return {}; }
  if (used === undefined || used > size) return {};
  return { used, size };
}
