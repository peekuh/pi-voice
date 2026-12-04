import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { configPath, loadConfig, saveProvider } from "./config.ts";
import { Dictation } from "./controller.ts";
import { CURSOR_FRAME_INTERVAL_MS, CursorAnimation } from "./cursor-animation.ts";
import { SpaceHold, type Clock } from "./hold.ts";
import { createComposerDraft, type ComposerDraft, type ComposerDraftUI } from "./omp-composer-draft.ts";
import { startRecording } from "./recorder.ts";
import { startTranscriptionStream } from "./stream.ts";
import type { Provider, StartRecording, StartTranscriptionStream, VoiceConfig } from "./types.ts";

/** Public OMP composer events; no host runtime or private SDK imports are needed. */
export interface ComposerVoiceKey {
  readonly id: string;
  readonly kind: "press" | "repeat" | "release";
  readonly raw: string;
  readonly text?: string;
}

export interface ComposerVoiceContext {
  readonly mode: string;
  readonly agent: { readonly kind: string };
  readonly hasUI: boolean;
  readonly ui: ComposerDraftUI & {
    readonly composer?: { addKeyHandler(handler: (key: ComposerVoiceKey) => boolean): () => void };
    onTerminalInput(handler: (data: string) => { consume?: boolean } | undefined): () => void;
    notify(message: string, level: "info" | "warning" | "error"): void;
  };
}

type LifecycleEvent = "session_start" | "session_before_switch" | "session_switch" | "session_shutdown" | "input";

export interface ComposerVoiceAPI {
  on(event: LifecycleEvent, handler: (event: unknown, ctx: ComposerVoiceContext) => void | Promise<void>): void;
  registerCommand(name: string, command: {
    description: string;
    handler(args: string, ctx: ComposerVoiceContext): Promise<void>;
  }): void;
}

export interface ComposerVoiceDependencies {
  loadConfig?: () => Promise<VoiceConfig>;
  saveProvider?: (provider: Provider) => Promise<void>;
  startRecording?: StartRecording;
  startStream?: StartTranscriptionStream;
  clock?: Clock;
  isTTY?: () => boolean;
}

const installations = new WeakSet<ComposerVoiceAPI>();
const nativeConflict = "OMP's native stt.enabled must be false (its default), or unbind app.stt.pushToTalk/app.stt.toggle in OMP settings; native handlers run before extension handlers. pi-voice does not change those settings.";

/** Kitty releases do not reach addKeyHandler on OMP 19.4. */
function isSpaceRelease(data: string): boolean {
  const key = /^\x1b\[32(?::[\d:]*)?(?:;(\d+):3)(?:;[\d:]*)?u$/.exec(data);
  return !!key && ((Number(key[1]) - 1) & ~192) === 0;
}

export function installComposerVoice(omp: ComposerVoiceAPI, dependencies: ComposerVoiceDependencies = {}): void {
  if (installations.has(omp)) return;
  installations.add(omp);
  const readConfig = dependencies.loadConfig ?? loadConfig;
  const writeProvider = dependencies.saveProvider ?? saveProvider;
  const clock: Clock = dependencies.clock ?? {
    now: () => performance.now(),
    set: (callback, ms) => { const timer = setTimeout(callback, ms); timer.unref(); return timer; },
    clear: timer => clearTimeout(timer as NodeJS.Timeout),
  };
  const animation = new CursorAnimation();
  let context: ComposerVoiceContext | undefined;
  let config: VoiceConfig | undefined;
  let draft: ComposerDraft | undefined;
  let hold: SpaceHold | undefined;
  let removeKey: (() => void) | undefined;
  let removeInput: (() => void) | undefined;
  let cursorTimer: NodeJS.Timeout | undefined;
  let holdTimer: unknown;
  let pendingSpaces = 0;
  let holding = false;
  let enabled = true;
  let installed = false;
  let epoch = 0;
  let inputSequence = 0;
  let composerSequence = 0;

  const controller = new Dictation({
    focused: () => installed && enabled,
    update: update => {
      if (update.final) draft?.finish(update.text);
      else draft?.preview(update.text);
    },
    clearPreview: () => draft?.cancel(),
    state: () => syncActivity(),
    error: message => context?.ui.notify(message, "error"),
  }, dependencies.startRecording ?? startRecording, dependencies.startStream ?? startTranscriptionStream);

  function mainTui(ctx: ComposerVoiceContext): boolean {
    return ctx.mode === "tui" && ctx.agent.kind === "main" && ctx.hasUI && (dependencies.isTTY?.() ?? !!process.stdout.isTTY);
  }

  function sampleActivity(): void {
    if (!config || !config.cursor.enabled || controller.state === "idle") return;
    draft?.activity(animation.update({
      state: controller.state,
      level: controller.audioLevel,
      active: controller.audioActive,
      nowMs: clock.now(),
      reducedMotion: config.cursor.reducedMotion,
      color: !process.env.NO_COLOR && process.env.TERM !== "dumb",
    }));
  }

  function syncActivity(): void {
    clearInterval(cursorTimer);
    cursorTimer = undefined;
    if (controller.state === "idle") {
      animation.reset();
      draft?.cancel();
      return;
    }
    if (controller.state === "recording") draft?.begin();
    sampleActivity();
    if (config?.cursor.enabled && controller.state === "recording" && !config.cursor.reducedMotion) {
      cursorTimer = setInterval(sampleActivity, CURSOR_FRAME_INTERVAL_MS);
      cursorTimer.unref();
    }
  }

  function flushSpaces(): void {
    const count = pendingSpaces;
    pendingSpaces = 0;
    if (count && installed && enabled) context?.ui.pasteToEditor(" ".repeat(count));
  }

  function cancel(): void {
    pendingSpaces = 0;
    holding = false;
    hold?.reset();
    controller.cancel();
  }

  function release(): void {
    hold?.release();
    flushSpaces();
  }

  function stop(): void {
    void controller.stop().catch(error => context?.ui.notify(String(error), "error"));
  }

  function dispose(): void {
    installed = false;
    cancel();
    removeKey?.();
    removeInput?.();
    removeKey = undefined;
    removeInput = undefined;
    draft?.dispose();
    draft = undefined;
    hold = undefined;
    context = undefined;
  }

  function onKey(key: ComposerVoiceKey): boolean {
    composerSequence = inputSequence;
    if (!enabled || key.kind === "release") return false;
    if (key.id === "space") {
      if (!holding && controller.state !== "idle") cancel();
      hold?.press();
      return true;
    }
    if (key.id === "ctrl+shift+r") {
      const state = controller.state;
      release();
      if (state === "recording") stop();
      else if (state === "transcribing") cancel();
      else if (config) controller.start(config);
      return true;
    }
    const busy = controller.state !== "idle";
    release();
    cancel();
    return busy && (key.id === "escape" || key.id === "ctrl+c");
  }

  function onInput(data: string): { consume?: boolean } | undefined {
    if (!enabled || !installed) return undefined;
    if (isSpaceRelease(data)) {
      if (!pendingSpaces && !holding) return undefined;
      release();
      return { consume: true };
    }
    if (!pendingSpaces && controller.state === "idle" && !holding) return undefined;
    const sequence = ++inputSequence;
    // A host shortcut/overlay can take a key before our composer hook. Cancel before
    // any later provider reply can paste into that changed focus/draft. No global key
    // is rewritten or swallowed, and ordinary composer edits flush pending taps first.
    queueMicrotask(() => {
      if (installed && inputSequence === sequence && composerSequence !== sequence) cancel();
    });
    return undefined;
  }

  async function install(ctx: ComposerVoiceContext): Promise<void> {
    if (!mainTui(ctx)) return;
    const generation = ++epoch;
    dispose();
    context = ctx;
    try {
      const loaded = await readConfig();
      if (generation !== epoch) return;
      config = loaded;
      if (!ctx.ui.composer) {
        ctx.ui.notify("pi-voice: This OMP host has no public composer hooks.", "error");
        return;
      }
      draft = createComposerDraft(ctx.ui);
      // Buffer candidate taps until SpaceHold resolves. Its legacy cadence detector
      // can wait up to one second for the first repeat; no speculative backspacing.
      hold = new SpaceHold({
        holdMs: config.holdMs,
        releaseMs: config.releaseMs,
        canRecord: () => installed && enabled && controller.state === "idle",
        tap: count => { pendingSpaces += count; },
        removeTaps: count => { pendingSpaces = Math.max(0, pendingSpaces - count); },
        start: () => { holding = true; pendingSpaces = 0; controller.start(loaded); },
        stop: () => { holding = false; stop(); },
      }, {
        now: clock.now.bind(clock),
        clear: timer => { clock.clear(timer); if (holdTimer === timer) holdTimer = undefined; },
        set: (callback, ms) => {
          const timer = clock.set(() => {
            if (holdTimer !== timer) return;
            holdTimer = undefined;
            callback();
            if (holdTimer === undefined) flushSpaces();
          }, ms);
          holdTimer = timer;
          return timer;
        },
      });
      installed = true;
      removeKey = ctx.ui.composer.addKeyHandler(onKey);
      removeInput = ctx.ui.onTerminalInput(onInput);
    } catch (error) {
      if (generation !== epoch) return;
      dispose();
      ctx.ui.notify(`pi-voice: ${error instanceof Error ? error.message : "Could not load configuration."}`, "error");
    }
  }

  omp.on("session_start", (_event, ctx) => install(ctx));
  omp.on("session_before_switch", (_event, ctx) => { if (mainTui(ctx)) { ++epoch; dispose(); } });
  omp.on("session_switch", (_event, ctx) => install(ctx));
  omp.on("session_shutdown", (_event, ctx) => { if (mainTui(ctx)) { ++epoch; dispose(); } });
  omp.on("input", (_event, ctx) => { if (mainTui(ctx)) cancel(); });

  omp.registerCommand("voice", {
    description: "Cloud dictation: status, provider groq|deepgram, on, off, cancel, doctor",
    handler: async (args, ctx) => {
      if (!mainTui(ctx) || !installed || !config) {
        ctx.ui.notify("Voice requires an interactive OMP main-agent prompt with composer hooks.", "error");
        return;
      }
      const command = args.trim().toLowerCase();
      if (/^provider (groq|deepgram)$/.test(command)) {
        cancel();
        const provider = command.endsWith("groq") ? "groq" : "deepgram";
        const generation = epoch;
        await writeProvider(provider);
        if (generation !== epoch) return;
        // Reinstall to pick up timing and provider options without retaining handlers.
        await install(ctx);
        if (installed) ctx.ui.notify(`Voice provider: ${config.provider}.`, "info");
      } else if (command === "off" || command === "on") {
        cancel();
        enabled = command === "on";
        ctx.ui.notify(`Voice ${enabled ? "on" : "off"}.`, "info");
      } else if (command === "cancel") {
        cancel();
        ctx.ui.notify("Voice cancelled.", "info");
      } else if (command === "doctor") {
        const secret = config[config.provider];
        let credential = process.env[secret.apiKeyEnv]?.trim() ? "environment key present" : "no environment key";
        if (secret.apiKeyFile) {
          const file = secret.apiKeyFile.startsWith("~/") ? join(homedir(), secret.apiKeyFile.slice(2)) : secret.apiKeyFile;
          credential += await access(file, constants.R_OK).then(() => "; key file readable", () => "; key file unreadable");
        }
        const transport = config.provider === "deepgram" ? "realtime WebSocket with interim results" : "phrase HTTP uploads";
        ctx.ui.notify(`${config.provider}/${secret.model}; ${transport}; ${credential}; public OMP composer; repeat-cadence hold detection with Kitty releases when available; candidate Space taps delayed until release/next composer key (up to 1s without releases); config ${configPath()}; recorder ${config.capture.ffmpegPath} (${config.capture.device}). ${nativeConflict}`, "info");
      } else if (!command || command === "status") {
        ctx.ui.notify(`Voice ${enabled ? "on" : "off"}: ${config.provider}/${config[config.provider].model} (${config.provider === "deepgram" ? "realtime" : "phrase batch"}); ${controller.state}. Hold Space; release to finalize. Ctrl+Shift+R toggles. Esc cancels.`, "info");
      } else ctx.ui.notify("Usage: /voice [status|provider groq|provider deepgram|on|off|cancel|doctor]", "warning");
    },
  });
}
