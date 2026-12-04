import assert from "node:assert/strict";
import { test } from "node:test";
import { installComposerVoice, type ComposerVoiceAPI, type ComposerVoiceContext, type ComposerVoiceKey } from "../src/omp-composer.ts";
import type { Clock } from "../src/hold.ts";
import type { Provider, TranscriptUpdate, VoiceConfig } from "../src/types.ts";

class TestClock implements Clock {
  time = 0;
  next = 0;
  timers = new Map<number, { at: number; callback: () => void }>();
  now() { return this.time; }
  set(callback: () => void, ms: number) {
    const id = ++this.next;
    this.timers.set(id, { at: this.time + ms, callback });
    return id;
  }
  clear(timer: unknown) { this.timers.delete(timer as number); }
  advance(ms: number) {
    const end = this.time + ms;
    for (;;) {
      let next: [number, { at: number; callback: () => void }] | undefined;
      for (const entry of this.timers) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
      if (!next) break;
      this.time = next[1].at;
      this.timers.delete(next[0]);
      next[1].callback();
    }
    this.time = end;
  }
}

interface Session {
  emit(update: TranscriptUpdate): void;
  finish(): void;
  signal: AbortSignal;
  config: VoiceConfig;
}

async function fixture() {
  const clock = new TestClock();
  const handlers = new Map<string, Array<(event: unknown, ctx: ComposerVoiceContext) => void | Promise<void>>>();
  const keys = new Set<(key: ComposerVoiceKey) => boolean>();
  const inputs = new Set<(data: string) => { consume?: boolean } | undefined>();
  const widgets = new Map<string, readonly string[]>();
  const notifications: Array<{ message: string; level: string }> = [];
  const sessions: Session[] = [];
  let command: ((args: string, ctx: ComposerVoiceContext) => Promise<void>) | undefined;
  let text = "";
  let caret = 0;
  let recordings = 0;
  let stopped = 0;
  let cancelled = 0;
  let audioBytes = 2;
  let config: VoiceConfig = {
    provider: "deepgram", language: "en", holdMs: 200, releaseMs: 180,
    maxSeconds: 60, timeoutMs: 10_000,
    groq: { model: "whisper-large-v3", apiKeyEnv: "PI_VOICE_TEST_NO_KEY" },
    deepgram: { model: "nova-3", apiKeyEnv: "PI_VOICE_TEST_NO_KEY" },
    capture: { ffmpegPath: "ffmpeg", device: "default" },
    cursor: { enabled: true, reducedMotion: true },
  };
  const ctx: ComposerVoiceContext = {
    mode: "tui", agent: { kind: "main" }, hasUI: true,
    ui: {
      getEditorText: () => text,
      pasteToEditor: inserted => {
        text = text.slice(0, caret) + inserted + text.slice(caret);
        caret += inserted.length;
      },
      setWidget: (key, content) => { if (content === undefined) widgets.delete(key); else widgets.set(key, content); },
      notify: (message, level) => { notifications.push({ message, level }); },
      composer: { addKeyHandler: handler => { keys.add(handler); return () => { keys.delete(handler); }; } },
      onTerminalInput: handler => { inputs.add(handler); return () => { inputs.delete(handler); }; },
    },
  };
  const api: ComposerVoiceAPI = {
    on: (event, handler) => { const current = handlers.get(event) ?? []; current.push(handler); handlers.set(event, current); },
    registerCommand: (_name, options) => { command = options.handler; },
  };
  const dependencies = {
    isTTY: () => true,
    clock,
    loadConfig: async () => config,
    saveProvider: async (provider: Provider) => { config = { ...config, provider }; },
    startRecording: () => {
      recordings++;
      return {
        stop: async () => { stopped++; return new Uint8Array(audioBytes); },
        cancel: () => { cancelled++; },
      };
    },
    startStream: (loaded: VoiceConfig, signal: AbortSignal, emit: (update: TranscriptUpdate) => void) => {
      const finished = Promise.withResolvers<void>();
      sessions.push({ emit, signal, config: loaded, finish: finished.resolve });
      return { pushAudio: () => {}, finish: () => finished.promise, cancel: () => {} };
    },
  };
  installComposerVoice(api, dependencies);
  async function event(name: string) { for (const handler of handlers.get(name) ?? []) await handler({}, ctx); }
  await event("session_start");
  function raw(data: string) {
    for (const handler of inputs) if (handler(data)?.consume) return true;
    return false;
  }
  function key(id: string, options: { raw?: string; kind?: ComposerVoiceKey["kind"]; composer?: boolean; text?: string } = {}) {
    const data = options.raw ?? (id === "space" ? " " : id);
    if (raw(data)) return true;
    if (options.composer === false || options.kind === "release") return false;
    for (const handler of keys) if (handler({ id, kind: options.kind ?? "press", raw: data, text: options.text })) return true;
    if (options.text) ctx.ui.pasteToEditor(options.text);
    return false;
  }
  function held() {
    key("space");
    for (let i = 0; i < 7; i++) { clock.advance(40); key("space", { kind: "repeat" }); }
  }
  return {
    api, dependencies, ctx, clock, keys, inputs, widgets, notifications, sessions,
    key, raw, held, event,
    command: async (value: string) => { assert.ok(command); await command(value, ctx); },
    text: () => text,
    edit: (value: string, position = value.length) => { text = value; caret = position; },
    audio: (bytes: number) => { audioBytes = bytes; },
    counts: () => ({ recordings, stopped, cancelled }),
    close: () => event("session_shutdown"),
  };
}

async function settle() { for (let i = 0; i < 5; i++) await Promise.resolve(); }

test("candidate Space taps commit on release or before the next edit, never by deleting user text", async () => {
  const f = await fixture();
  try {
    f.edit("leftRIGHT", 4);
    f.key("space");
    assert.equal(f.text(), "leftRIGHT");
    f.raw("\x1b[32;1:3u");
    assert.equal(f.text(), "left RIGHT");
    f.key("space");
    f.key("x", { text: "x" });
    assert.equal(f.text(), "left  xRIGHT");
    f.key("space");
    f.clock.advance(1_000);
    assert.equal(f.text(), "left  x RIGHT");
    assert.equal(f.counts().recordings, 0);
    assert.equal(f.widgets.size, 0);
  } finally { await f.close(); }
});

test("held repeats are suppressed and segmented finals paste at the native caret without submitting", async () => {
  const f = await fixture();
  try {
    f.edit("leftRIGHT", 4);
    f.held();
    assert.equal(f.counts().recordings, 1);
    assert.equal(f.text(), "leftRIGHT");
    const session = f.sessions[0];
    session.emit({ text: "first guess", final: false });
    session.emit({ text: "revised guess", final: false });
    assert.equal(f.text(), "leftRIGHT");
    assert.match([...f.widgets.values()].flat().join(""), /revised guess/);
    session.emit({ text: "first final", final: true });
    session.emit({ text: "next guess", final: false });
    session.emit({ text: "second final", final: true });
    assert.match(f.text(), /^left\s+first final\s+second final\s+RIGHT$/);
    f.raw("\x1b[32;1:3u");
    await settle();
    assert.equal(f.counts().stopped, 1);
    session.finish();
    await settle();
    assert.equal(f.widgets.size, 0);
    assert.match(f.text(), /RIGHT$/);
  } finally { await f.close(); }
});

test("silence and cancellation remove transient preview and ignore stale provider replies", async () => {
  const f = await fixture();
  try {
    f.audio(0);
    f.held();
    f.raw("\x1b[32;1:3u");
    await settle();
    assert.equal(f.widgets.size, 0);
    assert.equal(f.text(), "");
    f.held();
    const session = f.sessions.at(-1)!;
    session.emit({ text: "discard me", final: false });
    await f.command("cancel");
    session.emit({ text: "late final", final: true });
    assert.equal(session.signal.aborted, true);
    assert.equal(f.text(), "");
    assert.equal(f.widgets.size, 0);
  } finally { await f.close(); }
});

test("a key stolen by an overlay or host shortcut cancels pending and active ownership", async () => {
  const f = await fixture();
  try {
    f.key("space");
    f.key("tab", { composer: false });
    await settle();
    f.clock.advance(2_000);
    assert.equal(f.text(), "");
    f.held();
    const session = f.sessions[0];
    session.emit({ text: "overlay must not receive this", final: false });
    f.key("tab", { composer: false });
    await settle();
    session.emit({ text: "stale", final: true });
    assert.equal(session.signal.aborted, true);
    assert.equal(f.text(), "");
    assert.equal(f.widgets.size, 0);
    // Space which never reaches the composer never starts this recorder.
    f.key("space", { composer: false });
    assert.equal(f.counts().recordings, 1);
  } finally { await f.close(); }
});

test("ordinary user edits cancel in-flight transcription instead of overwriting later edits", async () => {
  const f = await fixture();
  try {
    f.held();
    const session = f.sessions[0];
    session.emit({ text: "retained final", final: true });
    f.raw("\x1b[32;1:3u");
    await settle();
    f.key("x", { text: "x" });
    const edited = f.text();
    session.emit({ text: "late replacement", final: true });
    session.finish();
    await settle();
    assert.equal(f.text(), edited);
    assert.match(edited, /retained final.*x/);
    assert.equal(f.widgets.size, 0);
  } finally { await f.close(); }
});

test("toggle stops rather than cancels, while status, doctor and invalid commands do not interrupt", async () => {
  const f = await fixture();
  try {
    f.key("ctrl+shift+r");
    const session = f.sessions[0];
    await f.command("status");
    await f.command("doctor");
    await f.command("unknown");
    assert.equal(session.signal.aborted, false);
    assert.ok(f.notifications.some(item => item.message.includes("stt.enabled must be false")));
    f.key("ctrl+shift+r");
    await settle();
    assert.equal(f.counts().stopped, 1);
    assert.equal(session.signal.aborted, false);
    session.emit({ text: "completed", final: true });
    session.finish();
    await settle();
    assert.equal(f.text(), "completed");
    assert.equal(f.widgets.size, 0);
  } finally { await f.close(); }
});

test("off yields native input, provider changes cancel and rebind once, repeated installs do not multiply hooks", async () => {
  const f = await fixture();
  try {
    installComposerVoice(f.api, f.dependencies);
    assert.equal(f.keys.size, 1);
    f.held();
    const old = f.sessions[0];
    await f.command("provider groq");
    assert.equal(old.signal.aborted, true);
    assert.equal(f.keys.size, 1);
    assert.equal(f.inputs.size, 1);
    f.held();
    assert.equal(f.sessions.at(-1)!.config.provider, "groq");
    await f.command("off");
    assert.equal(f.key("space", { text: " " }), false);
    assert.equal(f.text(), " ");
    await f.command("on");
    f.held();
    assert.equal(f.counts().recordings, 3);
  } finally { await f.close(); }
});

test("session switching and shutdown remove every key listener, candidate timer and pending response", async () => {
  const f = await fixture();
  f.held();
  const session = f.sessions[0];
  await f.event("session_before_switch");
  assert.equal(f.keys.size, 0);
  assert.equal(f.inputs.size, 0);
  assert.equal(f.clock.timers.size, 0);
  assert.equal(session.signal.aborted, true);
  await f.event("session_switch");
  assert.equal(f.keys.size, 1);
  f.key("space");
  await f.close();
  f.clock.advance(2_000);
  session.emit({ text: "stale", final: true });
  assert.equal(f.text(), "");
  assert.equal(f.keys.size, 0);
  assert.equal(f.inputs.size, 0);
  assert.equal(f.widgets.size, 0);
  assert.equal(f.clock.timers.size, 0);
});
