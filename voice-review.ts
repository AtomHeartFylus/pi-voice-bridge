import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { startSpeech, startSpeechSegments, speechBusy, stopSpeech, waitSpeechIdle } from './spike/response-speech.mjs';
import { createFinalReader } from './spike/final-reader.mjs';
import { createFinalCollector } from './spike/final-collector.mjs';
import { createVoiceReplyTracker } from './spike/voice-reply-tracker.mjs';
import { createCaptureScope, isAssistantEntryOnBranch } from './spike/voice-context.mjs';
import { createSteeringCaptureScope } from './spike/voice-steering.mjs';
import { VOICE_DEFAULTS, createVoiceSettingsStore, resolveVoiceSettings, buildVoiceRuntimeEnv } from './spike/voice-settings.mjs';
import { openVoiceSettings } from './spike/voice-settings-ui.mjs';
import { runtimeConfig } from './spike/runtime-config.mjs';
import { missingDefaultAssets } from './spike/voice-diagnostics.mjs';
import { BACKEND_ENV, parseBackendEnv } from './spike/backend-config.mjs';
import { ORDINARY_SPEECH_LIMIT, planOrdinarySpeech } from './spike/speech-segments.mjs';
import { createVoiceActivityWidget } from './spike/voice-activity-widget.mjs';

const script = fileURLToPath(new URL('./spike/stt-mic.mjs', import.meta.url));
// The process slot remains occupied until close, including across extension reloads.
const slotKey = Symbol.for('pi-voice-bridge.review-child');
const setupSlotKey = Symbol.for('pi-voice-bridge.setup');
const playbackSlotKey = Symbol.for('pi-voice-bridge.ordinary-playback');
const slots = globalThis as any;
const validText = (t: unknown): t is string => typeof t === 'string' && t.length <= 4096 && !!t.trim() && !/[\x00-\x1f\x7f-\x9f]/u.test(t) && !/^\s*[/!]/u.test(t);

const parseAutoSendFlag = (value: unknown) => {
  if (value !== 'on' && value !== 'off') throw new Error('--voice-auto-send requires on or off.');
  return value === 'on';
};
const parseMaxSecondsFlag = (value: unknown) => {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || Number(value) > 300) throw new Error('--voice-max-seconds requires an integer from 1 to 300.');
  return Number(value);
};
export function parseVoiceSettings(autoSend: unknown, seconds: unknown) {
  return { autoSend: parseAutoSendFlag(autoSend), maxSeconds: parseMaxSecondsFlag(seconds) };
}

export function operationLifetimeMs(manual: boolean, maxSeconds: number) {
  return 180000 + (manual ? maxSeconds * 1000 : 0);
}

export function createConfiguredSpeech(getEnv: () => any, impl: any = { start: startSpeech, startSegments: startSpeechSegments, busy: speechBusy, stop: stopSpeech, whenIdle: waitSpeechIdle }) {
  return { start: (text: string, options: any = {}) => impl.start(text, { ...options, env: getEnv() }),
    startSegments: (segments: string[], options: any = {}) => impl.startSegments(segments, { ...options, env: getEnv() }),
    busy: () => impl.busy(), stop: () => impl.stop(), whenIdle: () => impl.whenIdle() };
}

type TimingStage = 'f6-to-recording' | 'f7-to-validated-transcript' | 'f7-to-capture-close' | 'capture-cancel-to-close'
  | 'f6-to-first-speaking' | 'submission-to-settled' | 'speech-request-to-speaking' | 'speech-stop-to-close';

// Dependencies allow lifecycle tests without opening a device or starting a child.
export function install(pi: any, deps: any = {}) {
  // Internal opt-in; sample only this parent's monotonic clock (milliseconds).
  const onTiming = typeof deps.onTiming === 'function' ? deps.onTiming : undefined;
  const clock = deps.timingNow ?? (() => performance.now());
  const timingNow = (): number | undefined => {
    if (!onTiming) return;
    try { const now = clock(); if (Number.isFinite(now)) return now; } catch {}
  };
  const observe = (stage: TimingStage, from: number | undefined) => {
    if (from === undefined) return;
    const to = timingNow();
    if (to === undefined) return;
    const durationMs = to - from;
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    // Let synchronous work and promise continuations finish before notifying the sink.
    // Schedule only the two scalars, never an owner or payload.
    setImmediate(() => { try { void Promise.resolve(onTiming({ stage, durationMs })).catch(() => {}); } catch {} });
  };
  const spawn = deps.spawn ?? nodeSpawn;
  const isKeyRelease = deps.isKeyRelease ?? (() => false);
  const isKeyRepeat = deps.isKeyRepeat ?? (() => false);
  const matchesKey = deps.matchesKey ?? ((data: string, key: string) => data === ({ f6: '\x1b[17~', f7: '\x1b[18~', escape: '\x1b', enter: '\r' } as any)[key]);
  let runtimeEnv: any = { ...process.env }, activeSettings: any = { ...VOICE_DEFAULTS }, settingsOpen = false;
  const settingsStore = deps.settingsStore;
  let setupHintShown = false;
  let configuration: any = null, diagnostics: any = null;
  const abortConfiguration = () => { configuration?.controller.abort(); diagnostics?.controller.abort(); };
  const speech = deps.speech ?? createConfiguredSpeech(() => runtimeEnv);
  // A string avoids Pi's boolean presence rule: even --flag=false enables a boolean flag.
  pi.registerFlag('voice-auto-send', { type: 'string', default: 'off', description: 'on: request submission after F7/timeout; off: leave a draft (default)' });
  pi.registerFlag('voice-max-seconds', { type: 'string', default: '60', description: 'Maximum F6 duration: integer 1–300 seconds (default 60)' });
  pi.registerFlag('voice-control', { type: 'string', default: 'off', description: 'on: let THIS Pi process own the optional Windows remote-control receiver (also requires the saved remote-control setting not to be off)' });
  pi.registerFlag('voice-tts', { type: 'string', default: 'on', description: 'on: read attributed voice replies using the configured backend; off: text only' });
  // Deprecated names stay registered so old command lines are not unknown flags; they never activate anything.
  pi.registerFlag('voice-orchestrator', { type: 'string', default: 'off', description: 'DEPRECATED, no effect: use --voice-control on' });
  pi.registerFlag('voice-orchestrator-reader', { type: 'string', default: 'off', description: 'DEPRECATED, no effect: use --voice-reader on' });
  pi.registerFlag('voice-busy-steering', { type: 'string', default: 'off', description: 'on: dictate while working; steering or a new message if finished (default off)' });
  let settings = { autoSend: false, maxSeconds: 60 }, ttsEnabled = true, busySteering = false;
  let steeringDraft: any = null, steeringEdit: any = null;
  pi.registerFlag('voice-reader', { type: 'string', default: 'off', description: 'on: select THIS Pi process to read every final assistant response aloud in order, with queueing and /voice pause|resume (default off). Needs launch/restart with this flag; /reload cannot select it. Also needs the saved finalReaderEnabled permission not to be off, plus TTS' });
  // readerSelected is the RAW per-process --voice-reader selection; readerEnabled = selected AND effective finalReaderEnabled permission.
  let readerEnabled = false, readerSelected = false, readerContext: any = null, readerSession: any = null;
  let active: any = null, running = false, offTerminal: any = null;
  let playback: any = null, pendingListen: any = null, pendingEdit: any = null, terminalGeneration = 0;
  let binding: any = null, bindingEpoch = 0, bindingQueue = Promise.resolve(), bindingCtx: any = null, lastBindingCtx: any = null, bindingEnabled = false, bindFailed = false;
  // controlFault: the selected receiver failed or its close is unconfirmed. Local captures begun afterwards are draft-only
  // until a session reactivation binds a receiver successfully (or control is no longer selected and nothing is broken).
  let remoteIntent: any = null, bindingBroken = false, controlFault = false;
  let speechFence: any = null, idleSpeechWait: any = null, idleCaptureWait: any = null, idleOrdinaryWait: any = null;
  const speechQueue: any[] = [];
  const clearSpeechFence = () => { if (speechFence) clearTimeout(speechFence.timer); speechFence = null; };
  const clearSpeechQueue = () => {
    speechQueue.length = 0; clearSpeechFence(); idleSpeechWait = null;
    if (idleCaptureWait) idleCaptureWait.child.off?.('close', idleCaptureWait.closed);
    idleCaptureWait = null;
  };
  // Remote control needs BOTH the active setting (a saved OFF always wins) and this process's own
  // explicit --voice-control on. A saved ON alone permits control but never selects a recipient.
  const controlOK = (ctx: any) => {
    try {
      return running && bindingEnabled && bindingCtx === ctx && activeSettings.remoteControlEnabled === true && activeSettings.sttEnabled === true
        && pi.getFlag('voice-control') === 'on' && ctx.mode === 'tui' && ctx.hasUI === true && typeof ctx.sessionManager.getSessionId() === 'string';
    } catch { return false; }
  };
  const watchOrdinary = (owner: any) => {
    if (!owner || owner === playback || idleOrdinaryWait?.owner === owner || typeof owner.closed?.then !== 'function') return;
    const waiting = { owner }; idleOrdinaryWait = waiting;
    void Promise.resolve(owner.closed).then(() => {
      if (idleOrdinaryWait !== waiting || slots[playbackSlotKey] === owner) return;
      idleOrdinaryWait = null;
      if (running) { reader.wake(); drainSpeech(); }
    }, () => { /* Rejection is not closure proof; retain the ownership barrier. */ });
  };
  const ordinaryBusy = () => { const owner = slots[playbackSlotKey]; watchOrdinary(owner); return !!owner; };
  // Admission (provenance/eligibility of a final) is separate from transient playback gates: settings, doctor and setup
  // dialogs only delay playback of already-admitted finals; they never discard or reroute them.
  const readerAdmissible = (ctx: any) => !!(running && readerEnabled && ttsEnabled && ctx?.mode === 'tui' && ctx.hasUI);
  const readerGateOpen = () => !settingsOpen && !slots[setupSlotKey];
  // One transient UI dialog (settings, doctor or setup) owns the gate at a time; every opener refuses while it is set. Closing releases it
  // only for the current owner and then wakes queued reading and ordinary speech, which re-check every other hold, owner and context.
  let dialogOwner: any = null;
  const openDialogGate = (owner: any) => { dialogOwner = owner; settingsOpen = true; };
  const closeDialogGate = (owner: any) => {
    if (dialogOwner !== owner) return;
    dialogOwner = null; settingsOpen = false;
    if (running) { reader.wake(); drainSpeech(); }
  };
  // Only VoiceBridge's own widgets are replaced. Pi's editor, footer and theme stay intact.
  const activityWidgets = new Map<string, any>();
  const setVoiceWidget = (key: string, ctx: any, text?: string, phase?: string) => {
    const previous = activityWidgets.get(key);
    previous?.activity?.dispose(); activityWidgets.delete(key);
    if (previous && previous.ctx !== ctx) { try { previous.ctx.ui.setWidget(key, undefined); } catch {} }
    let activity: any;
    if (text !== undefined && phase && ctx.mode === 'tui' && ctx.hasUI && deps.truncateToWidth) {
      activity = createVoiceActivityWidget(text, phase, { truncateToWidth: deps.truncateToWidth, ...deps.activityTimers });
    }
    if (text !== undefined) activityWidgets.set(key, { ctx, activity });
    try { ctx.ui.setWidget(key, activity?.factory ?? (text === undefined ? undefined : [text])); }
    catch { activity?.dispose(); activityWidgets.delete(key); }
  };
  const clearActivityWidgets = () => {
    for (const [key, owner] of activityWidgets) {
      owner.activity?.dispose();
      try { owner.ctx.ui.setWidget(key, undefined); } catch {}
    }
    activityWidgets.clear();
  };
  // Count-only limit events (never reply text): an evicted or rejected final is not read, but the conversation keeps its full text.
  const onQueueLimit = (event: any) => {
    try {
      const where = event.source === 'collector' ? 'Awaiting-provenance queue' : 'Reading queue';
      const limit = `limit ${event.maxMessages} replies / ${event.maxUnits} text units`;
      const message = event.action === 'evicted'
        ? `${where} full: ${event.count} oldest waiting repl${event.count === 1 ? 'y' : 'ies'} (${event.units} text units) removed from reading to make room (${limit}). The full text stays in the conversation but will not be read from this queue automatically.`
        : `${where}: a new reply (${event.incomingUnits} text units) was not queued (${event.reason}; ${limit}). The full text stays in the conversation but will not be read from this queue automatically.`;
      readerContext?.ui.notify(message, 'warning');
    } catch {}
  };
  // Reader and collector skip events carry counts only; the notice never echoes the reply.
  const notifyUnspeakable = () => { try { readerContext?.ui.notify('Reading skipped a reply containing characters that cannot be spoken. The text stays in the conversation.', 'warning'); } catch {} };
  const reader = createFinalReader({ speech, onLimit: onQueueLimit,
    // Each queued reply is re-verified against its actual assistant entry on the CURRENT branch; an item that is
    // away is retained under the self-releasing 'anchor' hold (subject to queue limits, never read elsewhere).
    canPlayItem: (item: any) => !!readerContext && item.session === readerContext.sessionManager.getSessionId() && isAssistantEntryOnBranch(readerContext, item.session, item.entryId),
    onHold: () => { try { readerContext?.ui.notify('Reading held: the next queued reply belongs to another branch or session. Its text is preserved and plays only when that branch is current again (/voice resume re-checks).', 'warning'); } catch {} },
    canPlay: () => readerAdmissible(readerContext) && readerGateOpen() && readerContext.sessionManager.getSessionId() === readerSession && !active && !slots[slotKey] && !pendingListen && !playback && !ordinaryBusy(),
    onStatus: (state: any) => {
      if (!running || !readerEnabled || !readerContext?.hasUI) return;
      try { readerContext.ui.setStatus('voice-reader', state.pendingMessages ? `Reading: ${state.pendingMessages} replies${state.holds.length ? ' paused (' + state.holds.join(', ') + ')' : ''}` : undefined); } catch {}
      const phase = state.active && !state.holds.length ? (state.phase === 'speaking' ? 'speaking' : 'preparing') : undefined;
      setVoiceWidget('voice-reader', readerContext, !state.active ? undefined : state.holds.length ? 'Reading paused — waiting for audio to close…' : state.phase === 'speaking' ? 'Reading response (Esc pauses, F6 to speak)' : 'Preparing speech with configured backend (Esc pauses, F6 to speak)', phase);
    },
    onError: (error: any) => { try { readerContext?.ui.notify(`Reading paused: ${error.message}. Remaining text preserved; use /voice resume to retry.`, 'warning'); } catch {} },
    onSkip: () => notifyUnspeakable(),
  });
  const finals = createFinalCollector({ isEligible: readerAdmissible, onLimit: onQueueLimit, onSkip: () => notifyUnspeakable(),
    // Always true after enqueue: a documented cap rejection/eviction is reported by onLimit and must not be retried forever.
    onFinal: (text: string, meta: any) => { reader.enqueue(text, { id: `${meta.session}:${meta.id}`, session: meta.session, entryId: meta.id }); return true; },
    onUnresolved: () => { try { readerContext?.ui.notify('Final response preserved pending provenance, branch or queue availability. /voice resume retries without discarding it.', 'warning'); } catch {} },
  });
  const resumeReaderAfterCapture = () => {
    if (!active && !slots[slotKey] && !pendingListen) { reader.resume('capture'); reader.wake(); }
  };
  const intentOK = (intent: any) => {
    try { return remoteIntent === intent && !intent.settled && !intent.request.signal.aborted && performance.now() < intent.request.deadline && bindingCtx === intent.ctx && controlOK(intent.ctx) && running && intent.ctx.sessionManager.getSessionId() === intent.session && (intent.steering ? intent.scope.permits(intent.ctx) : (intent.ctx.sessionManager.getLeafId() === intent.leaf && intent.ctx.isIdle())) && !intent.ctx.hasPendingMessages() && intent.ctx.ui.getEditorText() === ''; } catch { return false; }
  };
  const settleIntent = (intent: any, result: string) => {
    if (!intent || intent.settled) return;
    intent.settled = true; clearTimeout(intent.timer); intent.request.signal.removeEventListener('abort', intent.abort);
    if (remoteIntent === intent) remoteIntent = null;
    intent.resolve(result);
  };
  const revokeIntent = (result = 'cancel-requested') => {
    const intent = remoteIntent; if (!intent) return;
    settleIntent(intent, result);
    if (pendingListen === intent) pendingListen = null;
    if (active?.remote === intent) cancel(active);
    resumeReaderAfterCapture();
  };
  const closeHandle = async (handle: any, ctx: any) => {
    try { await handle.close(); } catch { bindingBroken = true; controlFault = true; notify({ ctx }, 'External voice control shutdown not confirmed; restart blocked.', 'warning'); }
  };
  const closeBinding = () => {
    ++bindingEpoch; const old = binding, ctx = bindingCtx ?? lastBindingCtx; binding = null;
    bindingQueue = bindingQueue.then(async () => { if (old) await closeHandle(old, ctx); });
    return bindingQueue;
  };
  // A control failure cannot authorize automatic submission of local dictation.
  const preserveLocalTranscriptOnControlFailure = () => {
    const local = active && !active.remote ? active : null;
    if (local) {
      local.autoSend = false;
      if (!local.controlFaultNotified) {
        local.controlFaultNotified = true;
        notify(local, 'External voice control changed; local dictation will require draft review.', 'warning');
      }
    }
  };
  const reconcileBinding = () => {
    const ctx = bindingCtx;
    if (!bindingEnabled || !ctx || !controlOK(ctx)) {
      revokeIntent(); if (active?.remote) cancel(active);
      preserveLocalTranscriptOnControlFailure(); clearSpeechQueue();
      void closeBinding();
      return;
    }
    if (binding || bindFailed || bindingBroken) return;
    const epoch = ++bindingEpoch;
    const session = ctx.sessionManager.getSessionId();
    bindingQueue = bindingQueue.then(async () => {
      if (epoch !== bindingEpoch || bindingBroken || !bindingEnabled || bindingCtx !== ctx || !controlOK(ctx)) return;
      try {
        const create = deps.createControlReceiver ?? (await import('./spike/voice-control-ipc.mjs')).createControlReceiver;
        const handle = await create({ executablePath: runtimeConfig(runtimeEnv).controlHost, onCommand: (action: string, request: any) => control(ctx, session, epoch, action, request), onError: () => {
          if (epoch !== bindingEpoch) return;
          bindFailed = true; controlFault = true;
          revokeIntent('unavailable');
          if (active?.remote) cancel(active);
          preserveLocalTranscriptOnControlFailure(); clearSpeechQueue();
          void closeBinding();
          notify({ ctx }, 'External voice control unavailable; remote listening cancelled. Local dictation will require draft review.', 'warning');
        } });
        if (epoch !== bindingEpoch || !bindingEnabled || bindingCtx !== ctx || !controlOK(ctx)) { await closeHandle(handle, ctx); return; }
        binding = handle; controlFault = false;
      } catch { if (epoch === bindingEpoch) { bindFailed = true; controlFault = true; preserveLocalTranscriptOnControlFailure(); notify({ ctx }, 'External voice control unavailable: endpoint already occupied or startup error.', 'warning'); } }
    });
  };
  const status = (op: any, text?: string, phase?: string) => {
    setVoiceWidget('voice-review', op.ctx, text, phase);
    try { op.ctx.ui.setStatus('voice-review', text); } catch {}
  };
  const notify = (op: any, text: string, kind = 'info') => { try { op.ctx.ui.notify(text, kind); } catch {} };
  const sameBranch = (ctx: any, session: string, leaf: any) => {
    try { return ctx.sessionManager.getSessionId() === session && (ctx.sessionManager.getLeafId() === leaf || (leaf !== null && ctx.sessionManager.getBranch?.().some((entry: any) => entry.id === leaf))); } catch { return false; }
  };
  const playReply = (text: string, ctx: any, f6At?: number) => {
    if (!running || settingsOpen || slots[setupSlotKey] || !ttsEnabled || active || slots[slotKey] || playback || ordinaryBusy() || pendingListen || speechFence || ctx.mode !== 'tui' || !ctx.hasUI || !ctx.isIdle() || ctx.hasPendingMessages()) return;
    if (speech.busy()) { notify({ ctx }, 'Reading not started: the previous audio process has not closed.', 'warning'); return; }
    let plan: any = null;
    try { if (text.length > 4096) plan = planOrdinarySpeech(text, { options: runtimeConfig(runtimeEnv).ttsOptions }); }
    catch { notify({ ctx }, `Speech playback not started: invalid text/options or more than ${ORDINARY_SPEECH_LIMIT} UTF-16 units. The full response remains available as text.`, 'warning'); return; }
    const op: any = { version: 1, ctx, invalid: false, finished: false, blocked: false, awaitingClose: false, scheduled: false, idleWait: false, cursor: 0, batch: 0,
      session: ctx.sessionManager.getSessionId(), scope: createCaptureScope(ctx) };
    let resolveClosed: any;
    op.closed = new Promise(resolve => { resolveClosed = resolve; });
    const finish = (result: any) => {
      if (op.finished || op.awaitingClose || op.blocked) return;
      op.finished = true;
      if (playback === op) playback = null;
      if (slots[playbackSlotKey] === op) delete slots[playbackSlotKey];
      resolveClosed(result);
      if (running) {
        showDraft(ctx);
        if (!result?.ok && !op.invalid && result?.reason !== 'cancelled') notify(op, result?.reason === 'startup' ? 'Speech playback not started: text exceeds limits or runtime unavailable.' : 'Speech playback failed; the full response remains available as text.', 'warning');
        reader.wake(); drainSpeech();
      }
    };
    const current = () => {
      try {
        return running && !op.invalid && ttsEnabled && ctx.mode === 'tui' && ctx.hasUI && ctx.sessionManager.getSessionId() === op.session && !ctx.hasPendingMessages() && op.scope.permits(ctx) && ctx.isIdle() && !active && !slots[slotKey] && !pendingListen;
      } catch { return false; }
    };
    op.stop = () => {
      op.invalid = true;
      if (op.stopPromise) return op.stopPromise;
      // Publish the promise before a stop implementation can synchronously
      // request cancellation again through a parent callback.
      let settleStop: any;
      op.stopPromise = new Promise(resolve => { settleStop = resolve; });
      void (async () => {
        if (op.blocked) return false;
        if (op.finished) return true;
        if (!op.awaitingClose) {
          const sharedBusy = speech.busy();
          finish({ ok: false, reason: 'cancelled' });
          try { return sharedBusy ? await speech.stop() : true; } catch { return false; }
        }
        try {
          // Keep the stop mark on the owned ticket, not on the pending F6 or on shared speech state.
          op.ticketState.stopAt = timingNow();
          const confirmed = await (typeof op.handle?.stop === 'function' ? op.handle.stop() : speech.stop());
          if (!confirmed) return false;
          // busy() can change before this continuation; only the owned ticket's
          // actual closure can release its logical owner.
          await op.handle.closed;
          return op.finished && !op.blocked;
        } catch { return false; }
      })().then(settleStop, () => settleStop(false));
      return op.stopPromise;
    };
    const queueNext = () => {
      if (op.finished || op.invalid || op.scheduled || op.awaitingClose || op.blocked) return;
      op.scheduled = true;
      try { (deps.scheduleSpeechBatch ?? queueMicrotask)(() => {
        op.scheduled = false;
        if (op.finished || slots[playbackSlotKey] !== op) return;
        begin(plan.batches[op.batch]);
      }); } catch { op.scheduled = false; finish({ ok: false, reason: 'startup' }); }
    };
    op.wake = () => { if (plan) queueNext(); };
    const begin = (segments?: string[]) => {
      if (!current()) { op.invalid = true; finish({ ok: false, reason: 'cancelled' }); return; }
      if (settingsOpen || slots[setupSlotKey]) return; // The existing release scheduler wakes this owner.
      if (speech.busy()) {
        if (!op.idleWait && typeof speech.whenIdle === 'function') {
          op.idleWait = true;
          void Promise.resolve(speech.whenIdle()).then(() => { op.idleWait = false; if (!speech.busy()) op.wake(); }, () => {
            op.invalid = true; op.blocked = true;
            notify(op, 'Audio closure not confirmed; playback and capture remain blocked.', 'warning');
          });
        }
        return;
      }
      const state: any = { acknowledged: 0, start: op.cursor };
      op.ticketState = state; op.awaitingClose = true;
      try {
        const callbacks: any = { onState: (phase: string) => {
          if (op.invalid || op.finished || op.ticketState !== state) return;
          if (!current()) { interruptSpeech(ctx); return; }
          if (phase === 'speaking' && op.awaitingClose) {
            observe('speech-request-to-speaking', state.requestAt);
            observe('f6-to-first-speaking', f6At);
            f6At = undefined; // Only the first acknowledgement across all tickets in this reply.
            state.requestAt = undefined; // Only the first acknowledgement in this ticket.
          }
          status(op, phase === 'speaking' ? 'Reading response (Esc stops, F6 to speak)' : 'Preparing speech with configured backend (Esc stops, F6 to speak)', phase === 'speaking' ? 'speaking' : 'preparing');
        } };
        if (segments) callbacks.onProgress = (count: number) => {
          if (op.invalid || op.finished || op.ticketState !== state) return;
          if (!Number.isInteger(count) || count < state.acknowledged || count > state.acknowledged + 1 || count > segments.length) {
            notify(op, 'Invalid speech acknowledgement; the full response remains available as text.', 'warning');
            void op.stop(); return;
          }
          state.acknowledged = count; op.cursor = state.start + count;
        };
        state.requestAt = timingNow();
        const handle = segments ? speech.startSegments(segments, callbacks) : speech.start(text, callbacks);
        op.handle = handle;
        void Promise.resolve(handle.closed).then((result: any) => {
          if (op.ticketState !== state || op.finished) return;
          observe('speech-stop-to-close', state.stopAt); // This ticket's closed promise, not stop()'s timeout/ack.
          op.awaitingClose = false;
          if (op.invalid || !current()) { op.invalid = true; finish({ ok: false, reason: 'cancelled' }); return; }
          if (segments) {
            if (!result?.ok || result.completedSegments !== segments.length || state.acknowledged !== segments.length) { finish({ ok: false, reason: 'error' }); return; }
            op.batch++;
            if (op.batch < plan.batches.length) { queueNext(); return; }
          }
          finish(result);
        }, () => {
          op.invalid = true; op.blocked = true;
          notify(op, 'Audio closure not confirmed; playback and capture remain blocked.', 'warning');
        });
      } catch { op.awaitingClose = false; finish({ ok: false, reason: 'startup' }); }
    };
    playback = op; slots[playbackSlotKey] = op;
    status(op, 'Preparing speech with configured backend (Esc stops, F6 to speak)', 'preparing');
    begin(plan ? plan.batches[0] : undefined);
  };
  const drainSpeech = () => {
    if (!running || settingsOpen || slots[setupSlotKey] || !ttsEnabled || active || pendingListen || speechFence) return;
    const ordinary = slots[playbackSlotKey] ?? playback;
    if (ordinary) { watchOrdinary(ordinary); if (ordinary === playback && !ordinary.awaitingClose) ordinary.wake?.(); return; }
    const previous = slots[slotKey];
    if (previous) {
      if (speechQueue.length && !idleCaptureWait && typeof previous.child?.once === 'function') {
        const waiting: any = { child: previous.child }; idleCaptureWait = waiting;
        waiting.closed = () => { if (idleCaptureWait === waiting) { idleCaptureWait = null; queueMicrotask(drainSpeech); } };
        waiting.child.once('close', waiting.closed);
      }
      return;
    }
    if (speech.busy()) {
      if (speechQueue.length && !playback && !idleSpeechWait && typeof speech.whenIdle === 'function') {
        const waiting = Promise.resolve(speech.whenIdle()); idleSpeechWait = waiting;
        void waiting.then(() => { if (idleSpeechWait === waiting) { idleSpeechWait = null; drainSpeech(); } }, () => { if (idleSpeechWait === waiting) idleSpeechWait = null; });
      }
      return;
    }
    while (speechQueue.length) {
      const next = speechQueue[0];
      if (!sameBranch(next.ctx, next.session, next.leaf) || Date.now() >= next.expires) { speechQueue.shift(); continue; }
      if (!next.ctx.isIdle() || next.ctx.hasPendingMessages()) return;
      speechQueue.shift(); playReply(next.text, next.ctx, next.f6At); return;
    }
  };
  const enqueueReply = (text: string, ctx: any, f6At?: number) => {
    if (readerAdmissible(ctx)) return; // The source-anchored all-final reader owns this mode.
    if (!running || !ttsEnabled || ctx.mode !== 'tui' || !ctx.hasUI) return;
    if (text.length > ORDINARY_SPEECH_LIMIT) { notify({ ctx }, `Speech playback not started: more than ${ORDINARY_SPEECH_LIMIT} UTF-16 units. The full response remains available as text.`, 'warning'); return; }
    if (speechQueue.length === 4) { speechQueue.shift(); notify({ ctx }, 'Too many voice updates pending: the oldest remains text only.', 'warning'); }
    speechQueue.push({ text, ctx, f6At, session: ctx.sessionManager.getSessionId(), leaf: ctx.sessionManager.getLeafId(), expires: Date.now() + 120000 });
    drainSpeech();
  };
  // Carry marks with the existing attribution state, never with a parallel notion of the active turn.
  const replies = createVoiceReplyTracker({ onReply: (text: string, ctx: any, f6At?: number, submittedAt?: number) => {
    observe('submission-to-settled', submittedAt);
    enqueueReply(text, ctx, f6At);
  } });
  const showDraft = (ctx: any) => {
    if (!running || active || playback || ordinaryBusy() || pendingListen) return;
    status({ ctx }, steeringDraft?.ctx === ctx ? 'Steering draft — edit and press Enter; Esc keeps text only' : replies.draftText(ctx) === undefined ? undefined : 'Voice draft ready — the response will be read (Esc: text only)');
  };
  const flushDraftEdit = () => {
    const edit = pendingEdit;
    if (!edit) return;
    pendingEdit = null;
    if (!running || edit.generation !== terminalGeneration) return;
    replies.editDraft(edit.before, edit.ctx.ui.getEditorText(), edit.ctx); showDraft(edit.ctx);
  };
  const interruptSpeech = (ctx: any): boolean => {
    // Ordinary input/turn/wake must not truncate the independent final-reader queue.
    const ordinary = slots[playbackSlotKey] ?? playback;
    if (reader.snapshot().active || (!ordinary && readerAdmissible(ctx))) return false;
    watchOrdinary(ordinary);
    if (ordinary ? ordinary.version !== 1 || typeof ordinary.stop !== 'function' : !speech.busy()) return false;
    if (!active) status({ ctx }, 'Playback stop requested — waiting for audio to close…');
    void (async () => {
      let confirmed = false;
      try { confirmed = ordinary ? await ordinary.stop() : await speech.stop(); } catch {}
      if (!confirmed && running && !active && !pendingListen) notify({ ctx }, 'Playback stop not confirmed; a new capture remains blocked.', 'warning');
    })();
    return true; // An allowed stop was requested; this is not proof of actual closure.
  };
  const cancel = (op = active) => {
    if (!op || active !== op || op.invalid) return;
    op.invalid = true;
    if (op.remote && remoteIntent === op.remote) settleIntent(op.remote, performance.now() >= op.remote.request.deadline ? 'timeout' : 'cancel-requested');
    op.controller.abort();
    status(op, 'Cancellation requested — waiting for the audio process to close…');
    if (op.manual && !op.remote) op.cancelAt = timingNow();
    try { op.child.kill(); } catch {}
  };
  const currentCaptureContext = (op: any) => {
    try { return running && (!op.remote || (bindingEnabled && bindingCtx === op.ctx && op.bindingEpoch === bindingEpoch && controlOK(op.ctx) && (op.remote.settled || intentOK(op.remote)))) && op.ctx.mode === 'tui' && (op.steering || op.ctx.isIdle()) && !op.ctx.hasPendingMessages() && op.ctx.ui.getEditorText() === '' && op.ctx.sessionManager.getSessionId() === op.session && op.scope.permits(op.ctx); } catch { return false; }
  };
  const fresh = (op: any) => !op.invalid && currentCaptureContext(op);
  const safe = (op: any) => active === op && fresh(op);
  const draftFresh = (draft: any) => {
    try { return running && !draft.op.invalid && draft.generation === terminalGeneration && draft.ctx.mode === 'tui' && draft.ctx.sessionManager.getSessionId() === draft.op.session && !draft.ctx.hasPendingMessages() && draft.op.scope.permits(draft.ctx) && draft.ctx.ui.getEditorText() === draft.text && (!draft.op.remote || (bindingEnabled && bindingCtx === draft.ctx && draft.op.bindingEpoch === bindingEpoch && controlOK(draft.ctx))); } catch { return false; }
  };
  const dispatchSteering = (op: any, text: string) => {
    if (op.dispatched || !validText(text) || !fresh(op)) return;
    op.dispatched = true; steeringDraft = null; steeringEdit = null;
    clearSpeechQueue(); replies.invalidate();
    try {
      pi.sendUserMessage(text, { deliverAs: 'steer', expandPromptTemplates: false });
      notify(op, 'Submission requested: steering if Pi is working, otherwise a new message. Withdrawal after submission is not guaranteed.');
    } catch { notify(op, 'Submission request failed; no automatic retry.', 'error'); }
  };
  const deliverTranscript = (op: any, text: string) => {
    const ctx = op.ctx;
    if (!fresh(op) || (!op.steering && !ctx.isIdle())) return;
    observe('f7-to-validated-transcript', op.f7At);
    if (op.steering) {
      if (op.autoSend) dispatchSteering(op, text);
      else {
        ctx.ui.setEditorText(text);
        steeringDraft = { op, ctx, text, generation: terminalGeneration };
        status(op, 'Steering draft — edit and press Enter; Esc keeps text only');
        notify(op, 'Draft ready: Enter requests steering (or a new message if work has finished).');
      }
      return;
    }
    if (op.autoSend) {
      try {
        if (ttsEnabled) {
          replies.armAuto(text, ctx, op.f6At, timingNow());
          clearSpeechFence();
          const fence: any = {}; speechFence = fence;
          fence.timer = setTimeout(() => { if (speechFence === fence) { clearSpeechFence(); drainSpeech(); } }, 5000);
        }
        pi.sendUserMessage(text, { expandPromptTemplates: false });
        notify(op, 'Automatic submission requested to the session.');
      } catch { clearSpeechFence(); replies.invalidate(); notify(op, 'Automatic submission request failed; no retry.', 'error'); }
    } else {
      ctx.ui.setEditorText(text);
      if (ttsEnabled) replies.markDraft(text, ctx, op.f6At);
      showDraft(ctx); notify(op, 'Draft ready: review before sending.');
    }
  };
  const send = (op: any, message: any) => {
    if (active !== op || op.invalid) return;
    try { op.child.send(message, (error: any) => { if (error) cancel(op); }); } catch { cancel(op); }
  };
  const finish = (op: any, fromF7 = false) => {
    if (active !== op || op.invalid || (op.phase === 'finishing' || op.phase === 'processing')) return;
    if (op.manual && op.phase === 'recording' && safe(op)) {
      op.phase = 'finishing';
      if (fromF7 && !op.remote) op.f7At = timingNow();
      status(op, 'Stop requested — closing microphone and transcribing…');
      send(op, { type: 'finish' });
    } else cancel(op);
  };

  const effectiveSettings = (stored: any, bootstrap: any = {}) => {
    const flag = (name: string, key: string) => Object.hasOwn(stored, key) ? (typeof stored[key] === 'boolean' ? (stored[key] ? 'on' : 'off') : String(stored[key])) : bootstrap.flags ? bootstrap.flags[name] : pi.getFlag(name);
    const bool = (name: string, key: string) => {
      const value = flag(name, key);
      if (value !== 'on' && value !== 'off') throw new Error(`--${name} requires on or off.`);
      return value === 'on';
    };
    const capture = parseVoiceSettings(flag('voice-auto-send', 'autoSend'), flag('voice-max-seconds', 'maxSeconds'));
    return resolveVoiceSettings({ stored, env: bootstrap.env ?? process.env, legacy: { ...capture,
      ttsEnabled: bool('voice-tts', 'ttsEnabled'), busySteering: bool('voice-busy-steering', 'busySteering'),
      finalReaderEnabled: bool('voice-reader', 'finalReaderEnabled'), remoteControlEnabled: bool('voice-control', 'remoteControlEnabled') } });
  };
  // Listeners run before editor shortcuts. Handle active-operation controls here,
  // consume only those controls, and leave all ordinary input to Pi's editor.
  pi.on('session_start', (_event: any, ctx: any) => {
    clearActivityWidgets();
    abortConfiguration();
    bindingEnabled = false; bindingCtx = null; revokeIntent(); void closeBinding(); bindFailed = false;
    cancel(); clearSpeechQueue(); replies.invalidate(); pendingListen = null; pendingEdit = null;
    running = true;
    interruptSpeech(ctx);
    offTerminal?.(); offTerminal = null;
    const generation = ++terminalGeneration;
    try {
      activeSettings = effectiveSettings(settingsStore?.read() ?? {});
      runtimeEnv = buildVoiceRuntimeEnv(activeSettings, process.env);
      settings = { autoSend: activeSettings.autoSend, maxSeconds: activeSettings.maxSeconds };
      ttsEnabled = activeSettings.ttsEnabled; busySteering = activeSettings.busySteering;
      // Process scope: the raw flag selects THIS Pi process and survives every in-process session change; the saved/effective
      // finalReaderEnabled is only a permission/veto (saved OFF wins). Saved ON alone never reads.
      readerSelected = pi.getFlag('voice-reader') === 'on';
      readerEnabled = activeSettings.finalReaderEnabled === true && readerSelected; readerContext = ctx;
      // The active reader context is always the CURRENT session; queued items of other sessions stay protected by canPlayItem.
      readerSession = ctx.sessionManager.getSessionId();
      steeringDraft = null; steeringEdit = null;
      bindingEnabled = activeSettings.remoteControlEnabled === true && activeSettings.sttEnabled === true && pi.getFlag('voice-control') === 'on';
      if (!bindingEnabled) controlFault = bindingBroken; // a fault only matters while this process is the selected receiver
    } catch (error: any) { running = false; ctx.ui.notify(`Voice disabled: ${error.message}`, 'error'); return; }
    try {
      if (pi.getFlag('voice-orchestrator') === 'on' || pi.getFlag('voice-orchestrator-reader') === 'on') ctx.ui.notify('--voice-orchestrator/--voice-orchestrator-reader are deprecated and have no effect. Use --voice-control on and --voice-reader on to opt in.', 'warning');
    } catch {}
    if (ctx.mode !== 'tui') return;
    try { // Advisory only: a failed check must not skip the terminal handlers below.
      if (ctx.hasUI && !setupHintShown && missingDefaultAssets(activeSettings, deps.setupHintDefaults)) {
        setupHintShown = true;
        notify({ ctx }, 'VoiceBridge could not find default speech files. Run /voice-bridge config to choose or prepare backends.');
      }
    } catch {}
    try {
      offTerminal = ctx.ui.onTerminalInput((data: string) => {
        if (settingsOpen) return;
        flushDraftEdit();
        if (steeringEdit) { const apply = steeringEdit; steeringEdit = null; apply(); }
        if (isKeyRelease(data)) return;
        const op = active;
        if (op?.phase === 'dialog' && !op.invalid) return;
        const control = matchesKey(data, 'f6') ? 'f6' : matchesKey(data, 'f7') ? 'f7' : null;
        const escape = matchesKey(data, 'escape');
        // Esc belongs to the reader only while its own speech ticket is active (synthesis, playback or stopping until actual closure). A paused,
        // errored, foreign-held or provenance-only queue is preserved but owns no Esc: it passes to Pi so the agent can still be interrupted.
        if (escape && !op && !pendingListen && readerEnabled && reader.snapshot().active) {
          void reader.pause('user');
          if (!playback && !ordinaryBusy()) return { consume: true };
        }
        if (control && isKeyRepeat(data)) return { consume: true };
        if (pendingListen) {
          if (control === 'f6') return { consume: true };
          revokeIntent(); pendingListen = null; replies.invalidate(); resumeReaderAfterCapture();
          if (control === 'f7' || escape) return { consume: true };
        }
        if (control) {
          if (op) {
            if (control === 'f7') finish(op, true);
            return { consume: true };
          }
          return;
        }
        if (op) { cancel(op); clearSpeechQueue(); return; }
        if (steeringDraft) {
          const draft = steeringDraft;
          if (!draftFresh(draft)) { steeringDraft = null; steeringEdit = null; }
          else if (escape) { steeringDraft = null; steeringEdit = null; status({ ctx }); return { consume: true }; }
          else if (matchesKey(data, 'enter')) {
            steeringDraft = null; steeringEdit = null;
            ctx.ui.setEditorText('');
            dispatchSteering(draft.op, draft.text.trim());
            return { consume: true };
          } else {
            const apply = () => {
              if (steeringDraft !== draft) return;
              const text = ctx.ui.getEditorText();
              if (!validText(text)) { steeringDraft = null; return; }
              draft.text = text;
              if (!draftFresh(draft)) steeringDraft = null;
            };
            steeringEdit = apply;
            queueMicrotask(() => { if (steeringEdit === apply) { steeringEdit = null; apply(); } });
            clearSpeechQueue(); interruptSpeech(ctx);
            return;
          }
        }
        if (escape) {
          // Inherited busy audio is a reuse barrier, not Esc ownership when we cannot stop it.
          const owned = reader.snapshot().active || replies.draftText(ctx) !== undefined;
          clearSpeechQueue(); replies.invalidate();
          const stopping = interruptSpeech(ctx); showDraft(ctx);
          if (owned || stopping) return { consume: true };
          return;
        }
        clearSpeechQueue();
        if (playback || ordinaryBusy() || speech.busy()) interruptSpeech(ctx);
        const before = replies.draftText(ctx);
        if (before === undefined) { showDraft(ctx); return; }
        if (matchesKey(data, 'enter')) {
          replies.submitDraft(ctx.ui.getEditorText().trim(), ctx, timingNow()); showDraft(ctx);
        } else {
          // The observer precedes the editor. Follow only this known edit, not a
          // later programmatic replacement; no source text is changed here.
          const edit = { before, ctx, generation };
          pendingEdit = edit;
          queueMicrotask(() => { if (pendingEdit === edit) flushDraftEdit(); });
        }
      });
    } catch { cancel(); }
    if (readerEnabled) {
      // Selection is per Pi process, so a new current session is read without re-opt-in. Foreign queued finals are not
      // dropped and never played here (canPlayItem); playback still waits for the confirmed close of earlier audio.
      const foreign = reader.snapshot().queue.filter((item: any) => item.session !== readerSession).length;
      finals.flush(ctx); reader.resume('context'); reader.wake();
      if (foreign) ctx.ui.notify(`Reader: ${foreign} queued repl${foreign === 1 ? 'y' : 'ies'} from another session stay held, never read here; they play only if that session/branch is current again.`, 'warning');
    }
    // The raw per-process flag selects THIS process as receiver. A saved ON can permit control but never choose one.
    if (bindingEnabled && ctx.hasUI && offTerminal) {
      bindingCtx = lastBindingCtx = ctx;
      reconcileBinding();
    }
  });
  for (const event of ['session_before_switch', 'session_before_fork', 'session_before_tree', 'user_bash']) pi.on(event, (_event: any, ctx: any) => {
    abortConfiguration();
    if (readerEnabled && event !== 'user_bash') void reader.pause('context');
    steeringDraft = null; steeringEdit = null;
    revokeIntent(); cancel(); clearSpeechQueue(); replies.invalidate(); pendingListen = null; pendingEdit = null; interruptSpeech(ctx); showDraft(ctx);
  });
  pi.on('input', (event: any, ctx: any) => {
    abortConfiguration();
    steeringDraft = null; steeringEdit = null;
    revokeIntent(); cancel(); pendingListen = null; pendingEdit = null; interruptSpeech(ctx);
    const owned = replies.input(event, ctx);
    if (!owned) clearSpeechQueue();
    showDraft(ctx);
  });
  pi.on('before_agent_start', (event: any, ctx: any) => {
    abortConfiguration();
    steeringDraft = null; steeringEdit = null;
    // Incoming custom messages/events never preserve or authorize anything: a new run ends capture,
    // pending listens and playback; only our own armed input can attribute the reply.
    revokeIntent(); cancel();
    pendingListen = null; pendingEdit = null; interruptSpeech(ctx);
    const owned = replies.beforeAgentStart(event, ctx);
    if (owned) clearSpeechFence();
    if (!owned || playback) clearSpeechQueue();
    showDraft(ctx);
  });
  pi.on('agent_start', (event: any, ctx: any) => { replies.agentStart(event, ctx); });
  pi.on('message_start', (event: any, ctx: any) => { replies.messageStart(event, ctx); });
  pi.on('agent_end', (event: any, ctx: any) => {
    if (readerAdmissible(ctx)) { replies.invalidate(); finals.agentEnd({ ...event, type: 'agent_end' }, ctx); }
    else replies.agentEnd(event, ctx);
  });
  pi.on('agent_settled', (event: any, ctx: any) => {
    if (event.aborted) { clearSpeechQueue(); interruptSpeech(ctx); }
    if (!readerAdmissible(ctx)) replies.settled(event, ctx);
    finals.flush(ctx); drainSpeech(); reader.wake();
  });
  pi.on('session_shutdown', async (_event: any, ctx: any) => {
    abortConfiguration();
    if (readerEnabled) {
      const remaining = reader.snapshot().queue.length + finals.snapshot().pending.length;
      if (remaining) ctx.ui.notify(`Reading: ${remaining} replies remain in memory; stopping or replacing the runtime does not guarantee queue persistence.`, 'warning');
      void reader.dispose();
    }
    steeringDraft = null; steeringEdit = null;
    bindingEnabled = false; bindingCtx = null; revokeIntent(); const closing = closeBinding();
    running = false; cancel(); clearSpeechQueue(); replies.invalidate(); pendingListen = null; pendingEdit = null; ++terminalGeneration;
    if (active) status(active);
    if (playback) { playback.invalid = true; status(playback); }
    clearActivityWidgets();
    const ordinary = slots[playbackSlotKey] ?? playback;
    if (ordinary?.version === 1 && typeof ordinary.stop === 'function') void Promise.resolve(ordinary.stop()).catch(() => {});
    else void speech.stop();
    offTerminal?.(); offTerminal = null;
    await closing;
  });

  const control = (ctx: any, session: string, epoch: number, action: string, request: any): any => {
    if (!bindingEnabled || bindingCtx !== ctx || epoch !== bindingEpoch || ctx.sessionManager.getSessionId() !== session || !controlOK(ctx)) return 'unavailable';
    if (!['toggle', 'cancel', 'status'].includes(action) || !request?.signal || typeof request.deadline !== 'number' || !Number.isFinite(request.deadline)) return 'error';
    if (request.signal.aborted || performance.now() >= request.deadline) return 'timeout';
    if (settingsOpen || slots[setupSlotKey]) return 'busy';
    if (action === 'status') {
      if (remoteIntent || pendingListen) return 'preparing';
      if (active) return active.invalid ? 'cancel-requested' : ({ warm: 'preparing', starting: 'preparing', recording: 'recording', finishing: 'finishing', processing: 'processing' } as any)[active.phase] ?? 'busy';
      if (slots[slotKey]) return 'busy';
      if (playback || ordinaryBusy() || speech.busy()) return 'speaking';
      return running && offTerminal && ctx.isIdle() && !ctx.hasPendingMessages() && ctx.ui.getEditorText() === '' ? 'idle' : 'busy';
    }
    if (action === 'cancel') {
      const had = !!(active || steeringDraft || pendingListen || speechQueue.length || speech.busy() || replies.draftText(ctx) !== undefined || (readerEnabled && reader.snapshot().queue.length));
      if (readerEnabled && !active && !pendingListen) void reader.pause('user');
      steeringDraft = null; steeringEdit = null;
      revokeIntent(); cancel(); clearSpeechQueue(); replies.invalidate(); pendingListen = null; pendingEdit = null; interruptSpeech(ctx); showDraft(ctx); resumeReaderAfterCapture();
      return had ? 'cancel-requested' : 'idle';
    }
    if (remoteIntent || pendingListen) { revokeIntent(); pendingListen = null; return 'cancel-requested'; }
    if (active) {
      if (active.invalid) return 'cancel-requested';
      if (active.phase === 'warm' || active.phase === 'starting') { cancel(); return 'cancel-requested'; }
      if (active.phase === 'recording') { if (!safe(active)) { cancel(); return 'cancel-requested'; } finish(active); return 'finishing'; }
      return 'busy';
    }
    if (slots[slotKey] || !running || !offTerminal || (!ctx.isIdle() && !busySteering) || ctx.hasPendingMessages() || ctx.ui.getEditorText() !== '') return 'busy';
    return new Promise(resolve => {
      const steering = busySteering && !ctx.isIdle();
      const intent: any = { ctx, session, leaf: ctx.sessionManager.getLeafId(), request, resolve, settled: false, steering, scope: steering ? createSteeringCaptureScope(ctx) : null };
      intent.abort = () => { if (remoteIntent === intent) revokeIntent(performance.now() >= request.deadline ? 'timeout' : 'cancel-requested'); };
      remoteIntent = intent;
      request.signal.addEventListener('abort', intent.abort, { once: true });
      intent.timer = setTimeout(() => { if (remoteIntent === intent) revokeIntent('timeout'); }, Math.max(0, request.deadline - performance.now()));
      if (!intentOK(intent)) { revokeIntent('timeout'); return; }
      start(ctx, true, intent);
    });
  };

  const start = (ctx: any, manual: boolean, remote: any = null, steeringMode?: boolean, f6At?: number) => {
    if (!activeSettings.sttEnabled || settingsOpen || slots[setupSlotKey]) {
      if (remote) revokeIntent('unavailable');
      ctx.ui.notify(settingsOpen || slots[setupSlotKey] ? 'Close VoiceBridge configuration/settings before recording.' : 'STT disabled in active settings.', 'warning');
      return;
    }
    const steering = steeringMode ?? remote?.steering ?? (manual && busySteering && !ctx.isIdle());
    if (remote && !intentOK(remote)) { revokeIntent('unavailable'); return; }
    if (active || slots[slotKey]) { if (remote) revokeIntent('busy'); return; }
    if (!running || !offTerminal || ctx.mode !== 'tui' || !ctx.hasUI || (!ctx.isIdle() && !steering) || ctx.hasPendingMessages() || ctx.ui.getEditorText() !== '') {
      interruptSpeech(ctx);
      if (remote) revokeIntent('busy');
      ctx.ui.notify('Voice unavailable: an idle session and empty draft are required.', 'warning'); return;
    }
    const ordinary = slots[playbackSlotKey] ?? playback;
    if (speech.busy() || ordinary) {
      watchOrdinary(ordinary);
      if (pendingListen) return;
      const request = remote ?? { ctx, session: ctx.sessionManager.getSessionId(), leaf: ctx.sessionManager.getLeafId(), scope: steering ? createSteeringCaptureScope(ctx) : null };
      pendingListen = request; replies.invalidate();
      if (playback) playback.invalid = true;
      status({ ctx }, 'Playback stop requested — listening will start afterwards…');
      void (async () => {
        let confirmed = false;
        try { confirmed = await (reader.snapshot().active ? reader.pause('capture') : ordinary ? (ordinary.version === 1 && typeof ordinary.stop === 'function' ? ordinary.stop() : false) : speech.stop()); } catch {}
        if (pendingListen !== request) { resumeReaderAfterCapture(); return; }
        pendingListen = null;
        if (!confirmed || speech.busy() || playback || ordinaryBusy()) {
          status({ ctx }, 'Playback stop not confirmed — listening blocked');
          if (remote) revokeIntent('unavailable');
          notify({ ctx }, 'Playback stop not confirmed; microphone not opened.', 'warning'); resumeReaderAfterCapture(); return;
        }
        if ((!remote || intentOK(remote)) && running && ctx.sessionManager.getSessionId() === request.session && (steering ? request.scope.permits(ctx) : (ctx.sessionManager.getLeafId() === request.leaf && ctx.isIdle())) && !ctx.hasPendingMessages() && ctx.ui.getEditorText() === '') start(ctx, manual, remote, steering, f6At);
        else { if (remote) revokeIntent('unavailable'); showDraft(ctx); resumeReaderAfterCapture(); }
      })();
      return;
    }
    if (readerEnabled) void reader.pause('capture');
    replies.invalidate(); clearSpeechQueue(); pendingEdit = null;
    const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT;
    const env: Record<string, string> = {};
    for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP']) { const value = process.env[key] ?? (key === 'SystemRoot' ? systemRoot : undefined); if (value) env[key] = value; }
    if (systemRoot) env.PATH = path.join(systemRoot, 'System32');
    // Preserve only the explicit runtime configuration across the sanitized IPC boundary.
    for (const key of ['PI_VOICE_STT_RUNTIME', 'PI_VOICE_STT_MODELS', 'PI_VOICE_STT_ADAPTER', 'PI_VOICE_STT_OPTIONS']) {
      if (runtimeEnv[key] !== undefined) env[key] = runtimeEnv[key];
    }
    let child: any, session: any, leaf: any;
    try {
      session = ctx.sessionManager.getSessionId(); leaf = ctx.sessionManager.getLeafId();
      child = spawn(process.execPath, [script, manual ? '--pi-ipc-manual' : '--pi-ipc'], { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env });
    } catch { if (remote) revokeIntent('error'); ctx.ui.notify('Voice startup failed. Run /voice-bridge doctor to inspect the active configuration.', 'error'); resumeReaderAfterCapture(); return; }
    const op: any = { child, ctx, manual, remote, f6At, autoSend: manual && settings.autoSend && !controlFault, maxSeconds: settings.maxSeconds, controller: new AbortController(), invalid: false, phase: 'warm', result: null, session, leaf, steering, bindingEpoch, scope: steering ? (remote?.scope ?? createSteeringCaptureScope(ctx)) : createCaptureScope(ctx) };
    active = op; slots[slotKey] = op;
    if (manual && settings.autoSend && controlFault) { op.controlFaultNotified = true; notify(op, 'External voice control is unavailable; local dictation will require draft review.', 'warning'); }
    const timer = setTimeout(() => cancel(op), operationLifetimeMs(manual, op.maxSeconds));
    status(op, 'Preparing speech backend — microphone not yet active', 'preparing');
    const failedChild = () => { if (!op.invalid) { op.childFailure = true; cancel(op); } };
    child.on('error', failedChild);
    child.on('disconnect', () => { if (!op.result) failedChild(); });
    child.on('message', (message: any) => {
      if (active !== op || op.invalid) return;
      if (message?.type === 'ready' && op.phase === 'warm' && Object.keys(message).length === 1) {
        if (!safe(op)) { cancel(op); return; }
        if (manual) {
          op.phase = 'starting';
          status(op, 'Opening microphone…', 'preparing');
          send(op, { type: 'record', maxSeconds: op.maxSeconds });
        } else {
          op.phase = 'dialog'; status(op, 'Waiting for microphone confirmation');
          void (async () => {
            try {
              const choice = await ctx.ui.select('Record approximately 10 seconds from the microphone?', ['Cancel', 'Record'], { timeout: 60000, signal: op.controller.signal });
              if (choice !== 'Record' || !safe(op) || !child.connected) { cancel(op); return; }
              op.phase = 'capture'; status(op, 'Recording / transcribing…');
              send(op, { type: 'record' });
            } catch { cancel(op); }
          })();
        }
      } else if (manual && op.phase === 'starting' && message?.type === 'recording' && Object.keys(message).length === 1) {
        if (!safe(op)) { cancel(op); return; }
        op.phase = 'recording';
        observe('f6-to-recording', f6At);
        if (op.remote) settleIntent(op.remote, 'recording');
        status(op, `Listening${op.steering ? ' — steering dictation' : ''} — F7 finishes${op.autoSend ? ' and sends' : ''}, Esc cancels (max ${op.maxSeconds} s)`, 'listening');
      } else if (manual && ['recording', 'finishing', 'processing'].includes(op.phase) && message?.type === 'cue-warning' && Object.keys(message).length === 1) {
        // Playback is only a readiness hint. A delayed warning must not discard valid audio.
        if (!op.cueWarningShown && !op.result) {
          op.cueWarningShown = true;
          notify(op, 'Audio cue unavailable: follow the status above the editor.', 'warning');
        }
      } else if (manual && (op.phase === 'recording' || op.phase === 'finishing') && message?.type === 'processing' && Object.keys(message).length === 2 &&
        (message.reason === 'timeout' || (message.reason === 'manual' && op.phase === 'finishing'))) {
        if (!safe(op)) { cancel(op); return; }
        op.phase = 'processing';
        status(op, `${message.reason === 'timeout' ? 'Maximum time reached — ' : ''}Transcribing${op.autoSend ? ' — then automatic submission' : ''}…`, 'transcribing');
      } else if ((manual ? op.phase === 'processing' : op.phase === 'capture') && !op.result && message?.type === 'result' && Object.keys(message).length === 2 && validText(message.text)) {
        op.result = { text: message.text };
      } else if ((manual ? op.phase === 'processing' : op.phase === 'capture') && !op.result && message?.type === 'no-speech' && Object.keys(message).length === 1) {
        op.result = { noSpeech: true };
      } else cancel(op);
    });
    child.once('close', (code: number | null, signal: string | null) => {
      observe('f7-to-capture-close', op.f7At);
      observe('capture-cancel-to-close', op.cancelAt);
      clearTimeout(timer); op.controller.abort(); status(op);
      if (op.remote && remoteIntent === op.remote) settleIntent(op.remote, 'error');
      const accept = code === 0 && signal === null && safe(op) && op.result;
      // Release before submission: sendUserMessage can re-enter input/agent lifecycle hooks.
      if (active === op) active = null;
      if (slots[slotKey] === op) delete slots[slotKey];
      if (accept && fresh(op) && typeof op.result.text === 'string') {
        if (op.steering || ctx.isIdle()) deliverTranscript(op, op.result.text);
        else notify(op, 'Transcript not sent: context changed.', 'warning');
      } else if (accept && fresh(op) && op.result.noSpeech) notify(op, 'No speech detected.');
      else if ((op.childFailure || (!op.invalid && (code !== 0 || signal !== null))) && currentCaptureContext(op)) {
        notify(op, 'Voice capture failed. Run /voice-bridge doctor to inspect the active configuration.', 'warning');
      } else if (op.invalid) notify(op, 'Dictation cancelled.');
      else notify(op, 'Voice unavailable or result discarded.', 'warning');
      drainSpeech(); resumeReaderAfterCapture();
    });
  };

  const saveSettingsPatch = (patch: any, ctx: any, session: string, expected: any, validateReviewed?: (values: any) => void) => {
    if (ctx.sessionManager.getSessionId() !== session) throw new Error('Session changed: settings not saved.');
    const current = settingsStore.read(), preview = { ...current };
    for (const [key, value] of Object.entries(patch)) { if (value === null) delete preview[key]; else preview[key] = value; }
    effectiveSettings(preview);
    const saved = settingsStore.update(patch, { expected, validateEffective: (values: any) => { validateReviewed?.(values); return effectiveSettings(values); } });
    const desired = effectiveSettings(saved);
    if (running) {
      for (const key of ['autoSend', 'maxSeconds']) {
        if (Object.hasOwn(patch, key)) { settings[key] = desired[key]; activeSettings[key] = desired[key]; }
      }
    }
    const keys = new Set([...Object.keys(activeSettings), ...Object.keys(desired)]);
    const pendingReload = [...keys].filter(key => !isDeepStrictEqual(activeSettings[key], desired[key]));
    if (!running) pendingReload.push('runtime disabled');
    return { saved, active: { ...activeSettings }, pendingReload };
  };
  const runDoctor = async (ctx: any) => {
    if (ctx.mode !== 'tui' || !ctx.hasUI) { ctx.ui.notify('Use /voice-bridge doctor in the interactive TUI.', 'warning'); return; }
    if (settingsOpen || slots[setupSlotKey] || active || slots[slotKey] || pendingListen || remoteIntent || playback || ordinaryBusy() || speech.busy() || !ctx.isIdle() || ctx.hasPendingMessages()) {
      ctx.ui.notify('Finish active work, capture/playback or configuration before running diagnostics.', 'warning'); return;
    }
    const session = ctx.sessionManager.getSessionId(), leaf = ctx.sessionManager.getLeafId();
    const operation = { controller: new AbortController() };
    diagnostics = operation; openDialogGate(operation);
    const current = () => diagnostics === operation && !operation.controller.signal.aborted && ctx.sessionManager.getSessionId() === session && ctx.sessionManager.getLeafId() === leaf && ctx.isIdle() && !ctx.hasPendingMessages();
    let offInput: any;
    try {
      offInput = ctx.ui.onTerminalInput((data: string) => { if (matchesKey(data, 'escape')) { operation.controller.abort(); return { consume: true }; } });
      // Capture each source before awaiting. Preferences/flags/environment may
      // subsequently change; none of them are applied by this command.
      const wasRunning = running;
      const capturedActive = structuredClone(activeSettings), capturedEnv = { ...runtimeEnv };
      // Raw per-process flag selection (not permission): distinguishes dormant saved-ON control from a selected receiver.
      const controlSelected = pi.getFlag('voice-control') === 'on';
      const readerSelectedNow = pi.getFlag('voice-reader') === 'on';
      const withRuntimePaths = (values: any, env: any, preserveDormant = false) => {
        const c = runtimeConfig(env);
        const view = { ...values, sttRuntime: c.runtime, sttModels: c.models, kokoroDir: c.kokoro, python: c.python, controlHost: c.controlHost };
        for (const key of ['sttAdapter', 'ttsCommand', 'ttsArgs', 'sttOptions', 'ttsOptions']) {
          if (preserveDormant && Object.hasOwn(values, key)) view[key] = values[key];
          else if (Object.hasOwn(c, key)) view[key] = c[key]; else delete view[key];
        }
        return view;
      };
      let saved: any = {}, desired: any = {}, savedInvalid = false, desiredInvalid = false;
      try { saved = structuredClone(settingsStore?.read() ?? {}); } catch { savedInvalid = true; }
      if (!savedInvalid) {
        try { const effective = effectiveSettings(saved); desired = withRuntimePaths(effective, buildVoiceRuntimeEnv(effective, process.env), true); }
        catch { desiredInvalid = true; }
      } else desiredInvalid = true;
      const activeSnapshot = wasRunning ? withRuntimePaths(capturedActive, capturedEnv) : {};
      // Pending is a loaded-preferences comparison, not active projection vs
      // dormant desired drafts: an unchanged disabled draft is already loaded.
      const loadedPreferences = wasRunning ? withRuntimePaths(capturedActive, capturedEnv, true) : {};
      const keys = new Set([...Object.keys(loadedPreferences), ...Object.keys(desired)]);
      const pendingReload = desiredInvalid ? ['configuration'] : [...keys].filter(key => !isDeepStrictEqual(loadedPreferences[key], desired[key]));
      if (!wasRunning) pendingReload.push('runtime disabled');
      let checks: any[] = [{ code: 'runtime.disabled', status: 'not-checked', label: 'Active runtime unavailable', detail: 'No active configuration was substituted with desired preferences.' }];
      if (wasRunning) {
        const check = deps.checkVoiceConfiguration ?? (await import('./spike/voice-diagnostics.mjs')).checkVoiceConfiguration;
        if (!current()) return;
        const result = await check(runtimeConfig(capturedEnv), { sttEnabled: capturedActive.sttEnabled, ttsEnabled: capturedActive.ttsEnabled, requireControlHost: capturedActive.sttEnabled === true && capturedActive.remoteControlEnabled === true && controlSelected, signal: operation.controller.signal });
        checks = result.checks;
      }
      if (!current()) return;
      const open = deps.openVoiceDoctor ?? (await import('./spike/voice-doctor-ui.mjs')).openVoiceDoctor;
      if (!current()) return;
      await open(ctx, { saved, desired, active: activeSnapshot, pendingReload, running: wasRunning, checks, savedInvalid, desiredInvalid, controlSelected, readerSelected: readerSelectedNow, signal: operation.controller.signal });
    } catch {
      if (current()) ctx.ui.notify('VoiceBridge diagnostics could not complete. No settings were saved or activated; review configuration and retry.', 'error');
    } finally {
      offInput?.();
      if (diagnostics === operation) diagnostics = null;
      closeDialogGate(operation);
    }
  };
  pi.registerCommand('voice-bridge', { description: 'VoiceBridge guided setup or static diagnostics: /voice-bridge config|doctor', getArgumentCompletions: (prefix: string) => {
    const items = ['config', 'doctor'].filter(value => value.startsWith(prefix)).map(value => ({ value, label: value }));
    return items.length ? items : null;
  },
  handler: async (args: string, ctx: any) => {
    if (args.trim() === 'doctor') return runDoctor(ctx);
    if (args.trim() !== 'config' || ctx.mode !== 'tui' || !ctx.hasUI) { ctx.ui.notify('Use /voice-bridge config or /voice-bridge doctor in the interactive TUI.', 'warning'); return; }
    if (!settingsStore) { ctx.ui.notify('Settings store not configured for this instance.', 'error'); return; }
    if (settingsOpen || slots[setupSlotKey] || active || slots[slotKey] || pendingListen || remoteIntent || playback || ordinaryBusy() || speech.busy() || !ctx.isIdle() || ctx.hasPendingMessages()) {
      ctx.ui.notify('Finish active work, voice capture/playback or configuration before opening the setup wizard.', 'warning'); return;
    }
    const session = ctx.sessionManager.getSessionId();
    const operation = { controller: new AbortController(), editorOpen: false };
    configuration = operation; slots[setupSlotKey] = operation; openDialogGate(operation);
    let offConfigInput: any;
    const checkContext = () => {
      if (operation.controller.signal.aborted || ctx.sessionManager.getSessionId() !== session || !ctx.isIdle() || ctx.hasPendingMessages()) throw new Error('Setup cancelled: session or context changed; settings not saved.');
    };
    try {
      offConfigInput = ctx.ui.onTerminalInput((data: string) => {
        if (matchesKey(data, 'escape')) {
          operation.controller.abort();
          ctx.ui.notify('Setup cancellation requested; no settings will be saved. Partial installation files are retained.', 'warning');
          // Signal-aware dialogs close on abort; consume Esc to protect the
          // underlying editor. The non-signal-aware JSON editor must receive it.
          if (!operation.editorOpen) return { consume: true };
        }
      });
      const initial = structuredClone(settingsStore.read());
      const flagNames = ['voice-auto-send', 'voice-max-seconds', 'voice-tts', 'voice-busy-steering', 'voice-reader', 'voice-control'];
      const bootstrap = { env: { ...process.env }, flags: Object.fromEntries(flagNames.map(name => [name, pi.getFlag(name)])) };
      const variables: any = { sttRuntime: 'PI_VOICE_STT_RUNTIME', sttModels: 'PI_VOICE_STT_MODELS', kokoroDir: 'PI_VOICE_KOKORO_DIR', python: 'PI_VOICE_PYTHON', ...BACKEND_ENV };
      const applyPatch = (values: any, patch: any) => {
        const merged = structuredClone(values);
        for (const [key, value] of Object.entries(patch)) { if (value === null) delete merged[key]; else merged[key] = structuredClone(value); }
        return merged;
      };
      const backendSources = (values: any, env: any) => Object.fromEntries(Object.entries(variables).map(([key, variable]: any) => [key, Object.hasOwn(values, key) ? 'saved' : env[variable] !== undefined ? 'environment' : 'default']));
      const backendPreview = (values: any, sources: any = {}) => {
        const resolved = effectiveSettings(values, sources);
        const c = runtimeConfig(buildVoiceRuntimeEnv(resolved, sources.env ?? process.env));
        return { values: { ...resolved, sttRuntime: c.runtime, sttModels: c.models, kokoroDir: c.kokoro, python: c.python }, sources: backendSources(values, sources.env ?? process.env) };
      };
      // Per-field presentation does not validate a backend combination or authorize
      // effects. It preserves valid inputs when another field needs repair.
      const defaults = runtimeConfig({});
      const pathDefaults: any = { sttRuntime: defaults.runtime, sttModels: defaults.models, kokoroDir: defaults.kokoro, python: defaults.python };
      const inputs: any = {};
      for (const [key, variable] of Object.entries(variables) as [string, string][]) {
        try {
          let value: any;
          if (Object.hasOwn(initial, key)) value = initial[key];
          else if (bootstrap.env[variable] !== undefined) value = Object.hasOwn(BACKEND_ENV, key) ? parseBackendEnv(key, bootstrap.env[variable]) : bootstrap.env[variable];
          else value = pathDefaults[key];
          if (value !== undefined) resolveVoiceSettings({ stored: { [key]: value, ttsEnabled: false }, env: {} });
          inputs[key] = { available: true, value: structuredClone(value) };
        } catch { inputs[key] = { available: false }; }
      }
      if (!Object.hasOwn(initial, 'python') && bootstrap.env.PI_VOICE_PYTHON === undefined) inputs.python = inputs.kokoroDir.available ? { available: true, value: path.join(inputs.kokoroDir.value, 'venv-py313/Scripts/python.exe') } : { available: false };
      // Presentation failure must not prevent repairing a readable settings file.
      let preview: any = { values: null, sources: backendSources(initial, bootstrap.env), inputs };
      try { preview = { ...preview, ...backendPreview(initial, bootstrap) }; } catch {}
      const open = deps.openVoiceConfig ?? (await import('./spike/voice-config-ui.mjs')).openVoiceConfig;
      const engine = deps.setupEngine ?? (await import('./spike/voice-setup.mjs'));
      checkContext();
      const prepare = (patch: any) => {
        checkContext();
        const desired = effectiveSettings(applyPatch(initial, patch), bootstrap);
        for (const [key, variable] of [['sttAdapter', 'PI_VOICE_STT_ADAPTER'], ['ttsCommand', 'PI_VOICE_TTS_COMMAND']]) {
          if (Object.hasOwn(patch, key) && patch[key] === null && desired[key] !== undefined) throw new Error(`Reference backend overridden by ${variable}; remove that environment override before configuring the reference backend.`);
        }
        return desired;
      };
      const validateReviewed = (values: any, patch: any) => {
        checkContext();
        const expected = backendPreview(applyPatch(initial, patch), bootstrap), current = backendPreview(values);
        const keys = [
          ...(expected.values.sttEnabled ? ['sttRuntime', 'sttAdapter', 'sttOptions', ...(!expected.values.sttAdapter ? ['sttModels'] : [])] : []),
          ...(expected.values.ttsEnabled ? ['ttsCommand', 'ttsArgs', 'ttsOptions', ...(!expected.values.ttsCommand ? ['kokoroDir', 'python'] : [])] : []),
        ];
        if (keys.some(key => !isDeepStrictEqual(expected.values[key], current.values[key]) || expected.sources[key] !== current.sources[key])) throw new Error('Backend inputs changed since review; reopen setup before applying changes.');
      };
      const checkReviewed = (patch: any) => {
        checkContext();
        const latest = settingsStore.read();
        for (const key of Object.keys(patch)) if (!isDeepStrictEqual(initial[key], latest[key])) throw new Error('Settings changed while setup was open; rerun configuration before saving.');
        validateReviewed(applyPatch(latest, patch), patch);
      };
      await open(ctx, { file: settingsStore.file, initial: structuredClone(initial), preview: structuredClone(preview), checkReviewed,
        describeReviewed: (patch: any) => { checkContext(); return structuredClone(backendPreview(applyPatch(initial, patch), bootstrap)); },
        onEditorState: (open: boolean) => { operation.editorOpen = open; },
        // activeReader = actual selected mode; desiredReader = desired PERMISSION and the raw process selection (TTS is separate).
        speechContext: { runtimeAvailable: running, activeReader: readerEnabled, activeTts: ttsEnabled, readerSelected: pi.getFlag('voice-reader') === 'on',
          desiredReader: typeof preview.values?.finalReaderEnabled === 'boolean' ? preview.values.finalReaderEnabled && pi.getFlag('voice-reader') === 'on' : undefined },
        signal: operation.controller.signal,
        planReference: engine.createReferencePlan,
        executeReference: engine.executeReferencePlan,
        validate: engine.validateVoiceSetup,
        prepare,
        save: (patch: any) => {
          prepare(patch); checkReviewed(patch);
          return saveSettingsPatch(patch, ctx, session, initial, values => validateReviewed(values, patch));
        } });
    } catch (error: any) { ctx.ui.notify(`VoiceBridge setup not applied: ${error.message}`, 'error'); }
    finally {
      offConfigInput?.();
      if (configuration === operation) configuration = null;
      if (slots[setupSlotKey] === operation) delete slots[setupSlotKey];
      closeDialogGate(operation);
    }
  } });
  pi.registerShortcut('f6', { description: 'Voice: start direct listening (F7 finishes)', handler: (ctx: any) => { start(ctx, true, null, undefined, timingNow()); } });
  // An active operation's listener owns F7. A delayed editor callback must not
  // finish a replacement operation after the original child has closed.
  pi.registerShortcut('f7', { description: 'Voice: stop listening and transcribe', handler: () => {} });
  pi.registerCommand('voice-settings', { description: 'Persistent VoiceBridge settings (UI separate from Pi /settings)', handler: async (args: string, ctx: any) => {
    if (args.trim() || ctx.mode !== 'tui' || !ctx.hasUI) { ctx.ui.notify('Use /voice-settings in the interactive UI; arguments cannot set values.', 'warning'); return; }
    if (!settingsStore) { ctx.ui.notify('Settings store not configured for this instance.', 'error'); return; }
    if (settingsOpen || slots[setupSlotKey] || active || pendingListen || remoteIntent) { ctx.ui.notify('Finish voice capture or configuration before opening settings.', 'warning'); return; }
    const session = ctx.sessionManager.getSessionId();
    const dialog = {}; openDialogGate(dialog);
    try {
      const initial = settingsStore.read();
      const presentation = (values: any, env: any) => {
        const c = runtimeConfig(env);
        return { ...values, sttRuntime: c.runtime, sttModels: c.models, kokoroDir: c.kokoro, python: c.python, controlHost: c.controlHost };
      };
      let activePresentation: any = {};
      try { if (running) activePresentation = presentation(activeSettings, runtimeEnv); } catch { /* Runtime unavailable; never expose raw environment. */ }
      // Per-process facts: only the raw launch flags select the reader/control process; saved permission never does.
      await openVoiceSettings(ctx, { file: settingsStore.file, active: activePresentation, saved: initial,
        process: { running, reader: readerSelected, control: pi.getFlag('voice-control') === 'on' },
        // Without a saved override, a capture field resolves from its own launch flag or default only, so its startup
        // value stays known even when another part of the draft configuration is invalid.
        captureStartup: (key: string) => key === 'autoSend' ? parseAutoSendFlag(pi.getFlag('voice-auto-send'))
          : key === 'maxSeconds' ? parseMaxSecondsFlag(pi.getFlag('voice-max-seconds')) : undefined,
        preview: (patch: any) => {
          const values = { ...initial };
          for (const [key, value] of Object.entries(patch)) { if (value === null) delete values[key]; else values[key] = value; }
          const effective = effectiveSettings(values);
          return presentation(effective, buildVoiceRuntimeEnv(effective, process.env));
        }, save: (patch: any) => {
        if (ctx.sessionManager.getSessionId() !== session) throw new Error('Session changed: settings not saved.');
        const current = settingsStore.read(), preview = { ...current };
        for (const [key, value] of Object.entries(patch)) { if (value === null) delete preview[key]; else preview[key] = value; }
        effectiveSettings(preview);
        const saved = settingsStore.update(patch, { expected: initial, validateEffective: effectiveSettings });
        let desired: any;
        try { desired = effectiveSettings(saved); }
        catch (error: any) { ctx.ui.notify(`Saved, but startup configuration invalid: ${error.message}. Reload required.`, 'warning'); return { saved, active: { ...activeSettings }, pendingReload: ['configuration'] }; }
        if (running) {
          for (const key of ['autoSend', 'maxSeconds']) {
            if (Object.hasOwn(patch, key)) { settings[key] = desired[key]; activeSettings[key] = desired[key]; }
          }
        }
        const keys = new Set([...Object.keys(activeSettings), ...Object.keys(desired)]);
        const pendingReload = [...keys].filter(key => !isDeepStrictEqual(activeSettings[key], desired[key]));
        if (!running) pendingReload.push('runtime disabled');
        return { saved, active: { ...activeSettings }, pendingReload };
      } });
    } catch (error: any) { ctx.ui.notify(`Settings not applied: ${error.message}`, 'error'); }
    finally { closeDialogGate(dialog); }
  } });
  pi.registerCommand('voice', { description: 'Capture or cancel; pause/resume/status for the final reader', getArgumentCompletions: (prefix: string) => {
    const items = ['cancel', 'pause', 'resume', 'status'].filter(value => value.startsWith(prefix)).map(value => ({ value, label: value }));
    return items.length ? items : null;
  }, handler: (args: string, ctx: any) => {
    const command = args.trim();
    if (['pause', 'resume', 'status'].includes(command)) {
      if (!readerEnabled) {
        ctx.ui.notify(readerSelected
          ? 'Final reader not enabled: this process has --voice-reader on, but saved finalReaderEnabled is off (user-scope veto). Enable that permission in /voice-settings, then reload preferences.'
          : 'Final reader not selected in this Pi process. Launch or restart Pi with --voice-reader on (also needs saved finalReaderEnabled not off and TTS); saved ON + /reload cannot select it, and there is no in-session toggle.', 'warning'); return;
      }
      if (command === 'pause') return reader.pause('user');
      if (command === 'resume') {
        if (!readerAdmissible(ctx)) { ctx.ui.notify('Resume needs an interactive TUI with TTS enabled.', 'warning'); return; }
        readerContext = ctx; readerSession = ctx.sessionManager.getSessionId();
        finals.flush(ctx); reader.resume('user'); reader.resume('error'); reader.resume('context'); reader.resume('anchor'); resumeReaderAfterCapture(); reader.wake();
      }
      const state = reader.snapshot();
      ctx.ui.notify(`Reading: ${state.queue.length} replies queued, ${finals.snapshot().pending.length} awaiting provenance; holds: ${state.holds.join(', ') || 'none'}.`, 'info'); return;
    }
    if (args.trim() === 'cancel') { if (readerEnabled && !active && !pendingListen) void reader.pause('user'); steeringDraft = null; steeringEdit = null; revokeIntent(); cancel(); clearSpeechQueue(); replies.invalidate(); pendingListen = null; pendingEdit = null; interruptSpeech(ctx); showDraft(ctx); resumeReaderAfterCapture(); return; }
    if (args.trim()) { ctx.ui.notify('Use /voice, /voice cancel, or /voice pause/resume/status. Reading finals is selected only by launching Pi with --voice-reader on; there is no in-session toggle.', 'warning'); return; }
    start(ctx, false);
  } });
}
export default async function (pi: any) {
  const { isKeyRelease, isKeyRepeat, matchesKey, truncateToWidth } = await import('@earendil-works/pi-tui');
  const { getAgentDir } = await import('@earendil-works/pi-coding-agent');
  const settingsStore = createVoiceSettingsStore({ file: path.join(getAgentDir(), 'voice-bridge.json') });
  install(pi, { isKeyRelease, isKeyRepeat, matchesKey, truncateToWidth, settingsStore });
}
