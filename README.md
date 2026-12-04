# pi-voice

Hold-Space dictation for **Pi and OMP**, with **Deepgram realtime streaming** and an optional **Groq phrase-transcription** backend.

Deepgram is the default: microphone PCM is sent continuously over one WebSocket, interim text updates in place, and final results commit without duplication. Release flushes the server's final results. Groq instead uploads completed speech phrases. No local recognition model, LLM cleanup, spoken replies, or automatic submission.

Pi and OMP share the recording, providers and microphone meter. OMP selects its adapter by the public UI available in the running host; the modern composer does not import the legacy editor.

## Requirements

- Pi 1.2.0+ or OMP 18.8.4+, with the chosen CLI's supported runtime. Node.js 22.19+ runs the installer and development checks.
- `ffmpeg` on PATH and permission to use the microphone.
- A Groq or Deepgram API key and an internet connection.
- No other extension replacing the selected host's main editor or implementing competing voice input.

Verified on Linux with Pi 1.2.0 and OMP 18.8.4. Linux recording uses the default PulseAudio/PipeWire source. The recorder also has macOS AVFoundation and Windows DirectShow argument handling, but those platforms have not been live-tested. Windows requires an explicit `capture.device`.

## Install in Pi

For a fresh installation, use Pi's native package manager:

```sh
pi install git:github.com/peekuh/pi-voice
```

Restart Pi or run `/reload`. Pi owns the package checkout and registration; no extra extension wrapper is needed. Installing does not change your voice provider, credentials, or OMP configuration.

This project is distributed from Git. **Do not install `npm:pi-voice`: that npm name belongs to an unrelated package.** npm publication remains disabled.

### Migrate an earlier checkout-based Pi install

If you already have our managed `~/.pi/agent/extensions/cloud-voice.ts`, use the updated checkout's installer instead of keeping the wrapper alongside a native installation:

```sh
npm run install:local -- --host pi
```

It delegates to `pi install git:github.com/peekuh/pi-voice`, then removes only the recognized legacy wrapper after native installation succeeds. It verifies the wrapper's marker, re-export, and referenced package identity. Unrelated, modified, symlinked, or unverified wrappers are refused rather than deleted. If Pi installation fails, the old wrapper is left intact. The user-global operation does not grant trust to unrelated project resources in the installer's working directory.

The Pi CLI must be on PATH. Custom profiles use `--pi-dir /exact/agent/root`; otherwise the installer respects `PI_CODING_AGENT_DIR` and then Pi's default agent root.

### Updates and removal

```sh
pi list
pi update git:github.com/peekuh/pi-voice
pi remove git:github.com/peekuh/pi-voice
```

Removal unregisters/removes the Pi package, not your shared `~/.config/pi-voice` keys/config or OMP installation. Restart Pi or `/reload` after package changes.

## OMP and combined checkout setup

The convenience installer still asks **Pi**, **OMP**, or **Both** in an interactive terminal:

```sh
npm run install:local
```

Scripts must select explicitly:

```sh
npm run install:local -- --host omp
npm run install:local -- --host both
```

Pi uses its native Git package registration. OMP discovers `~/.omp/agent/extensions/cloud-voice.ts`, a symbolic link directly to this checkout's `omp.ts`. Re-running the installer replaces the old managed forwarding file with this link so standalone OMP can resolve its bundled SDK imports. Keep the checkout in place and restart OMP after changes; do not link to a disposable Pi-managed cache directory.

The installer does not change global OMP settings. On **OMP 19.4**, if the built-in dictation feature is enabled, turn it off with `omp config set stt.enabled false` and restart OMP: its native Space handler otherwise runs before extensions. Older editor-based OMP versions disable the built-in handler only on the extension-owned editor.

### Local Pi development

To register this checkout with Pi without cloning it:

```sh
npm run install:local -- --host pi --pi-source local
```

This is still native package management, not a wrapper. Pi loads the resolved checkout path without copying it. Keep the checkout in place and update it directly; native package updates do not pull a local source. Keep only one source registered: remove the Git source before switching to local development, or use `pi remove /absolute/path/to/checkout` before switching back to Git.

## Credentials

Both hosts share `~/.config/pi-voice/config.json` and private credential files. Native installation needs no keys; configure `DEEPGRAM_API_KEY`/`GROQ_API_KEY` or `apiKeyFile` as described below before dictating.

To import a labelled key file from a checkout or unpacked package:

```sh
npm run install:local -- --host both --keys-file /absolute/path/to/api-keys.txt
```

Use `Groq: ...` and `Deepgram: ...` on separate lines (`GROQ_API_KEY=...` and `DEEPGRAM_API_KEY=...` also work). The optional import stores raw copies in `~/.config/pi-voice/groq.key` and `deepgram.key` with mode `0600`; the source file is left untouched and existing provider/model preferences are preserved. For a single raw Groq key, use `--groq-key-file`. Input and destinations are checked before invoking Pi; private files are written only after successful native installation.

## Development

The host supplies its editor and keyboard APIs. To run repository development checks:

```sh
npm ci --ignore-scripts
npm run check
```

## Dictate

1. Hold **Space** until the recording cursor appears (minimum 600 ms plus enough repeats to recognize the cadence).
2. Speak while holding. Space repeats do not move the cursor. Deepgram's interim transcript updates as speech arrives and may revise earlier words in the current hypothesis.
3. Release to finalize the stream. Wait for the normal cursor to return before reviewing the final text.
4. Review the text and press **Enter** yourself.

Releasing without speaking is a normal no-op: the draft stays unchanged and the cursor returns to its ordinary state without a no-input notification. The same applies to a clean release before the first audio frame. Actual microphone, capture-process, and connection failures are still reported.

Pi and older OMP editors insert candidate spaces immediately and roll back only the held run. OMP 19.4 buffers candidate spaces until key-up, the next typed key, or the repeat timeout, so it never has to delete draft text to start recording. Release ends a hold; without key-up events, a 250 ms repeat gap ends it.

**Ctrl+Shift+R** toggles recording without a hold. **Escape** or **Ctrl+C** cancels capture and pending responses, removing only the owned interim hypothesis; finalized text remains. Focus loss, session replacement, and extension shutdown also cancel pending work. Another editing key clears the provisional preview before performing its normal action. Submitting the draft cancels pending transcription so it cannot appear in the next prompt. User edits are never replaced wholesale.

Neither host adds a persistent voice footer. In OMP 19.4, the composer owns the caret: a temporary preview above the draft shows interim words and the sound meter during dictation. Only confirmed text is pasted at the native caret. Editing cancels pending results rather than moving them to a different insertion point. Pi and older editor-based OMP versions retain their inline preview.

### Audio-reactive recording cursor

While recording, the cursor responds to microphone volume through a single 50 ms RMS envelope with square-root sensitivity. Height can change on each acoustic/display update (up to 60 Hz); it is no longer forced to climb or fall one block per 16 Hz tick. Linux capture requests mono 16 kHz audio in 512-byte fragments—measured at approximately 16 ms per callback instead of the previous 50 ms delivery.

Active sound uses a four-second saturated hue cycle. Silence turns the cursor neutral gray immediately while its height finishes decaying. The color clock runs independently at about 15 Hz and continues its phase through silence. This follows controlled-audio measurements of Claude Code 2.1.318 rather than assuming its color-update cadence was also its height-update cadence.

The envelope still tolerates 200 ms of missing audio delivery before treating a stalled input as stale. Actual silent PCM does not wait for that grace period. Ordinary key-repeat/editor redraws reuse the cached appearance; unchanged glyph/color frames do not repaint.

In Pi's default fullscreen mode, cursor-only animation updates the cursor cell rather than clearing and repainting the composer row. A scoped output adapter narrows only a recognized native frame whose surrounding row bytes are unchanged. Text edits, cursor movement, resizing, screen clears, unknown output formats, and regular-screen mode retain Pi's normal rendering path. No independent background terminal writes or installed-Pi patches are used.

The cursor becomes steady and muted while the stream finalizes, then the previous cursor mode is restored. Cancellation, focus loss, and extension shutdown also restore it. The indicator is rendering only: it does not insert characters, shift the draft, start another recording, or make extra transcription requests.

Terminal cells provide eight height steps rather than arbitrary pixel scaling. Set `cursor.reducedMotion` to `true` for a fixed recording indicator, or `cursor.enabled` to `false` to keep the ordinary caret. A nonempty `NO_COLOR` environment variable disables the rainbow but retains sound-responsive height.

## Commands

```text
/voice                       Show status
/voice doctor                Show credential presence, capture settings, and key protocol
/voice provider groq         Select Groq phrase HTTP transcription
/voice provider deepgram     Select Deepgram realtime WebSocket transcription
/voice on                    Enable held-Space recognition
/voice off                   Restore normal Space behavior
/voice cancel                Discard capture or cancel a request
```

Deepgram uses [its realtime Listen WebSocket](https://developers.deepgram.com/reference/speech-to-text/listen-streaming) with `interim_results=true`, raw mono 16 kHz PCM, and server endpointing. Each `is_final` result commits its segment; `speech_final` is not used as a substitute for segment finality. On release, `CloseStream` flushes pending audio and the client waits for final results, metadata, and a clean server close.

Groq uses its prerecorded HTTP API on speech segments: a 600 ms pause commits a phrase and uninterrupted speech splits at 12 seconds. Groq request starts are spaced at least 3.1 seconds apart for its published 20 RPM free-tier limit. It does not provide Deepgram-style interim captions. Provider/account limits still apply; there is no automatic fallback between the two.

## Configuration

Default: `~/.config/pi-voice/config.json`. Override with `PI_VOICE_CONFIG=/absolute/path/config.json`. Values are read at session startup; restart or `/reload` after editing them. Provider commands persist to the same file.

A minimal Groq setup:

```json
{
  "provider": "groq",
  "groq": {
    "apiKeyFile": "/absolute/path/to/private/groq.key"
  }
}
```

A Deepgram setup:

```json
{
  "provider": "deepgram",
  "deepgram": {
    "apiKeyFile": "/absolute/path/to/private/deepgram.key"
  }
}
```

API-key files must contain a single raw key. A nonempty `GROQ_API_KEY` or `DEEPGRAM_API_KEY` environment variable takes precedence over the configured file. The `apiKeyEnv` field can select another environment variable; file paths support `~/`. Use absolute paths to avoid dependence on the project directory. No literal credentials, shell commands, or custom API URLs are accepted in configuration.

All defaults (only override what you need):

```json
{
  "provider": "deepgram",
  "language": "en",
  "holdMs": 600,
  "releaseMs": 250,
  "maxSeconds": 120,
  "timeoutMs": 30000,
  "groq": {
    "model": "whisper-large-v3-turbo",
    "apiKeyEnv": "GROQ_API_KEY"
  },
  "deepgram": {
    "model": "nova-3",
    "apiKeyEnv": "DEEPGRAM_API_KEY"
  },
  "capture": {
    "ffmpegPath": "ffmpeg",
    "device": "default"
  },
  "cursor": {
    "enabled": true,
    "reducedMotion": false
  }
}
```

`language: "auto"` selects Deepgram's realtime `language=multi`; for Groq it omits the language hint. For explicit Groq hints use ISO 639-1 codes such as `en`; Deepgram accepts its supported language tags. Model/language availability remains provider-specific.

`maxSeconds` is bounded to 1–300 seconds. Hitting the duration or audio-buffer cap stops capture with an error, retaining finalized text and removing the owned interim preview. `timeoutMs` bounds Deepgram opening/finalization or each Groq request, not the entire live recording. There are no retries, provider switches, or local fallbacks.

## Privacy and permissions

- Audio is mono 16 kHz PCM in process memory; Groq phrases are wrapped as WAV. Normal dictation writes no audio files.
- Recording begins only after the hold threshold. There is no pre-recording buffer: wait for the recording indicator before speaking.
- Audio leaves your machine only for the selected provider's encrypted HTTPS/WSS transcription connection. Provider retention, pricing, and account limits apply.
- No keyboard-device access, global hotkey daemon, clipboard injection, root permission, or OS input-group changes.
- API errors do not include response bodies or keys. The extension does not log audio or transcripts.
- `capture.ffmpegPath` executes a local program with your privileges. Keep the configuration trusted.

## Verification

```sh
npm run check
npm run check:package
```

The regression suite covers realtime interim/final transitions, owned preview replacement, cursor and suffix preservation, cancellation, WebSocket finalization, audio bounds, held-key cadence, provider errors, and private credential import.

The package smoke creates a real tarball, checks its shipped runtime/installer/documentation files, and installs it through Pi in isolated profiles. It verifies fresh/repeated installation, resource-filter preservation, native removal, legacy-wrapper migration, and an actual offline `/voice doctor` session. It uses no real model or speech credentials and never records microphone audio. Run it from a development checkout with the Pi dev dependency, `npm`, `tar`, and POSIX `python3` available; all scratch state is removed afterward.

### Live Pi and OMP smoke

For **standalone OMP** (Linux), test the binary itself without model or speech credentials:

```sh
python3 scripts/smoke-omp-startup.py --omp "$(command -v omp)" --silent-hold
```

This installs the normal symlink in a disposable profile, opens the TUI, invokes `/voice doctor`, and verifies typed spaces and silent hold/release using a local ffmpeg silence source. On 19.4, `--audio /path/to/jfk.wav --provider deepgram` (or `groq`) opts into a real speech request using your configured key and the public Whisper JFK fixture. The compatibility workflow runs the credential-free check against pinned and latest standalone releases, independently of the development SDK.

The older editor-specific live harness below is for **Pi and pre-composer OMP**:

```sh
python scripts/smoke-live.py --host pi --provider both
python scripts/smoke-live.py --host omp --provider both
python scripts/smoke-live.py --host omp --provider deepgram --reduced-motion
env -u NO_COLOR python scripts/smoke-live.py --host omp --capture /tmp/pi-voice-cursor-frames
```

This Linux-only smoke requires the selected `pi` or `omp` binary, `ffmpeg`, `pactl`, `paplay`, configured provider keys, and a running PulseAudio-compatible server. It consumes real API quota and downloads the public [Whisper JFK speech fixture](https://github.com/openai/whisper/blob/main/tests/jfk.flac).

It starts actual CLI PTYs with normal installed-extension discovery and records from an isolated PulseAudio/PipeWire null-sink monitor through the real ffmpeg recorder. It injects a held-Space cadence, batched/unlabelled input, explicit and missing key-up events, bracketed paste, and a 350 ms event-loop stall. It observes real editor text/cursor snapshots, rather than substituting a fake editor or recorder. Before installation, `--extension ./omp.ts` (or `./index.ts`) loads only that adapter plus the observer in the temporary session.

The OMP run keeps native `stt.enabled` true in a temporary overlay, verifies that only the extension-owned native Space handler is disabled, checks `/voice off` cannot fall back to local STT, and starts a new session with `/new` before dictating again. It uses native volatile-text APIs and restores input/cursor behavior without modifying OMP's global settings.

For Deepgram, a transport observer requires one live WebSocket, continuous PCM, server `is_final:false` hypotheses rendered before the first speech pause, zero prerecorded HTTP uploads, and `CloseStream` followed by clean server finalization. Final editor text must match the committed server segments without duplicated interims. A second live utterance verifies that Escape removes the owned provisional text and blocks late results.

The cursor checks capture actual editor-render output and native-cursor visibility. They require a small neutral-gray cursor in silence, taller levels with the measured active-color saturation during speech, a steady finalizing indicator, and restoration after release/Escape. `--reduced-motion` verifies fixed height/color; `NO_COLOR` verifies the monochrome path. `--capture` saves public-fixture ANSI cursor frames without storing credentials or microphone recordings.

`--capture` additionally writes timestamped native terminal-output JSONL for motion replay; this preserves actual update timing instead of judging smoothness from still frames alone.

The Pi fullscreen smoke requires **zero composer-row erases and zero cursor-only animation paints during settled silence**, then verifies reactive speech updates and resize recovery. OMP uses its own component renderer; its smoke checks the resulting cursor, display width, resize behavior, and restored native cursor rather than assuming Pi's output-frame format.

Verified on Linux with Pi 1.2.0 and OMP 18.8.4: 278 regression tests plus TypeScript checking, native Pi installation/migration checks, live realtime transcription, silent release and cancellation in both hosts, and controlled-volume cursor captures. CLI smoke checks use injected terminal events, not physical desktop keyboard/window-manager input; interception outside the CLI remains environment-dependent.

### Controlled-volume reference check

The same 440 Hz PCM tone sequence was played through isolated PulseAudio monitors into actual Claude Code, Pi, and OMP sessions. Steady-state height measurements:

| Sine amplitude | Claude Code 2.1.318 | Pi voice | OMP voice |
| --- | ---: | ---: | ---: |
| −50 dBFS | 3 | 3 | 3 |
| −35 dBFS | 7 | 7 | 7 |
| −20 dBFS | 8 | 8 | 8 |
| Silence | 1, gray | 1, gray | 1, gray |

The fitted response reaches full height in roughly 150 ms on the strong step and returns to minimum in roughly 100 ms after silent PCM. Claude's observed updates showed similar rapid, non-uniform transitions. The four-second hue period and fixed active RGB bounds (82–224) were measured directly. This is a fit to observable behavior, not a claim about Claude's internal implementation or a guarantee of identical perception on every terminal.

## Layout

```text
index.ts             Pi editor and slash-command integration
omp.ts               OMP adapter selection (host capabilities, not version strings)
src/omp-composer.ts  Public OMP composer hooks and temporary live preview
src/omp-legacy.ts    Older OMP custom editor, volatile transcript and cursor
src/omp-cursor.ts    Native OMP mid-draft cursor painting
src/cursor-style.ts  Host-independent cursor appearance
src/hold.ts          Space gesture and legacy repeat-gap detection
src/controller.ts    Recording/transcription ownership and cancellation
src/audio-meter.ts   PCM loudness envelope without retaining audio
src/cursor.ts        Audio-reactive software-cursor rendering
src/cursor-animation.ts Cached smoothing, height hysteresis and presentation clock
src/cursor-output.ts Narrow cursor-only native frames without row erasure
src/recorder.ts      ffmpeg capture and WAV encoding
src/providers.ts     Groq HTTPS transcription and shared credential resolution
src/stream.ts        Provider dispatch and Groq phrase queue/rate spacing
src/deepgram.ts      Realtime WebSocket, PCM delivery, and server finalization
src/transcript.ts    Owned interim span replacement and final commits
src/segmenter.ts     Energy-based speech boundaries, without a recognition model
src/credentials.ts   Labelled credential-file parsing
src/config.ts        Strict shared configuration and provider persistence
scripts/install.ts   Native Pi installation, OMP entrypoint and private key setup
scripts/install-host.ts Interactive host detection and selection
scripts/install-pi.ts Verified legacy-wrapper migration through Pi's native CLI
scripts/smoke-package.ts Packed-artifact native install/remove/load verification
scripts/smoke-live.py Real Pi/OMP, PulseAudio, and live-provider verification
scripts/smoke-observer.ts Runtime/terminal evidence collector
```

MIT licensed.
