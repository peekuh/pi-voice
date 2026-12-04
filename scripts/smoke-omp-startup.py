"""OMP standalone compatibility smoke. No credentials or audio unless --audio WAV is supplied."""
import argparse
from contextlib import ExitStack
import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import tempfile
import termios
import time

parser = argparse.ArgumentParser(description=__doc__)
mode = parser.add_mutually_exclusive_group()
mode.add_argument('--audio', type=Path, help='opt in to a real 19.4 composer dictation using public JFK speech audio')
mode.add_argument('--silent-hold', action='store_true', help='test actual recording and release using local ffmpeg silence, without a microphone or keys')
parser.add_argument('--omp', default='omp', help='compiled host executable to check')
parser.add_argument('--provider', choices=['deepgram', 'groq'], default='deepgram')
args = parser.parse_args()
exe = shutil.which(args.omp)
if not exe:
    parser.error('OMP executable not found')
exe = str(Path(exe).resolve())
repo = Path(__file__).resolve().parent.parent
with ExitStack() as cleanup:
    root = Path(cleanup.enter_context(tempfile.TemporaryDirectory(prefix='voice-omp-startup-')))
    agent = root / '.omp' / 'agent'
    env = {'PATH': os.environ['PATH'], 'HOME': str(root), 'TERM': 'xterm-256color', 'LANG': 'C.UTF-8',
           'PI_CODING_AGENT_DIR': str(agent), 'OMP_SKIP_SETUP': '1', 'PI_VOICE_CONFIG': str(root / 'voice.json'),
           'OPENAI_API_KEY': 'unused-startup-test', 'PI_TIMING': '1'}
    if args.audio:
        for var in ('XDG_RUNTIME_DIR', 'PULSE_SERVER', 'PULSE_COOKIE'):
            if var in os.environ:
                env[var] = os.environ[var]
        audio = args.audio.resolve(strict=True)
        settings = Path(os.getenv('PI_VOICE_CONFIG', Path.home()/'.config/pi-voice/config.json'))
        cfg = json.loads(settings.read_text()) if settings.exists() else {}
        provider = cfg.get(args.provider, {})
        key_var = provider.get('apiKeyEnv', f'{args.provider.upper()}_API_KEY')
        if key_var in os.environ:
            env[key_var] = os.environ[key_var]
        if 'apiKeyFile' in provider:
            provider['apiKeyFile'] = str(Path(provider['apiKeyFile']).expanduser().resolve())
        sink = f'voice_omp_smoke_{os.getpid()}'
        module = subprocess.check_output(['pactl', 'load-module', 'module-null-sink', 'sink_name='+sink, 'rate=16000', 'channels=1'], text=True).strip()
        cleanup.callback(subprocess.run, ['pactl', 'unload-module', module], check=True)
        (root/'voice.json').write_text(json.dumps({'provider': args.provider, args.provider: provider,
            'capture': {'device': sink+'.monitor'}}))
    elif args.silent_hold:
        if not shutil.which('ffmpeg'):
            parser.error('--silent-hold requires ffmpeg on PATH')
        capture = root/'silent-capture'
        capture.write_text('#!/bin/sh\nprintf "%s" "$$" > "$HOME/capture.pid"\n'
                           'exec ffmpeg -nostdin -loglevel error -re -f lavfi -i anullsrc=r=16000:cl=mono -f s16le pipe:1\n')
        capture.chmod(0o700)
        (root/'voice.json').write_text(json.dumps({'provider':'groq','capture':{'ffmpegPath':str(capture)}}))
    subprocess.run(['node', str(repo / 'scripts/install.ts'), '--host', 'omp', '--omp-dir', str(agent)],
                   cwd=root, env=env, check=True)
    # Observe the real draft, not the voice adapter. Use ordinary extension discovery (no -e).
    (agent/'extensions'/'zzz-ready.ts').write_text('''import {writeFileSync,renameSync} from "node:fs";
export default api => {let timer; api.on("session_start",(_,ctx)=>{timer=setInterval(()=>{
 const file=process.env.HOME+"/draft";writeFileSync(file+".tmp",ctx.ui.getEditorText());renameSync(file+".tmp",file);
},40);});api.on("session_shutdown",()=>clearInterval(timer));};''')
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 32, 180, 0, 0))
    child = subprocess.Popen([exe, '--offline', '--no-session', '--no-lsp', '--no-title', '--no-skills',
                              '--no-rules', '--model', 'openai/gpt-4o-mini'], cwd=root, env=env,
                             stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    output = bytearray()
    def pump(seconds):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if not select.select([master], [], [], min(.03, max(0, end-time.monotonic())))[0]:
                continue
            try:
                chunk = os.read(master, 65536)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                chunk = b''
            if not chunk:
                raise RuntimeError('OMP exited before verification completed')
            output.extend(chunk)
            if b'\x1b[6n' in chunk:
                os.write(master, b'\x1b[1;1R')
            if b'\x1b[?u' in chunk:
                os.write(master, b'\x1b[?1u\x1b[?1;2c')
    def screen():
        return ' '.join(re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', output.decode(errors='replace')).split())
    def until(predicate, seconds=12):
        end = time.monotonic()+seconds
        while not predicate():
            pump(.05)
            if b'Failed to load extension' in output or time.monotonic() >= end:
                raise RuntimeError('OMP startup/interaction failed: '+screen()[-2000:])
    def hold(seconds):
        end = time.monotonic()+seconds
        while time.monotonic() < end:
            os.write(master, b' '); pump(.036)
    draft = root/'draft'
    try:
        until(draft.exists, 50)
        os.write(master, b'\x1b[200~/voice doctor\x1b[201~'); pump(.2); os.write(master, b'\r')
        until(lambda: 'repeat-cadence hold detection' in screen())
        print('PASS: installed extension discovered and /voice doctor responded', flush=True)
        os.write(master, b'left'); until(lambda: draft.read_text() == 'left')
        os.write(master, b' '); pump(.04); os.write(master, b'right')
        until(lambda: draft.read_text() == 'left right')
        print('PASS: ordinary Space followed by typing preserves draft order', flush=True)
        if args.silent_hold:
            os.write(master, b' '); pump(.5); hold(1.3)
            pid = int((root/'capture.pid').read_text())
            until(lambda: not Path(f'/proc/{pid}').exists())
            until(lambda: draft.read_text() == 'left right')
            os.write(master, b'!'); until(lambda: draft.read_text() == 'left right!')
            assert 'No speech detected' not in screen()
            print('PASS: held Space started capture, release stopped it, and silent dictation left the draft editable', flush=True)
        if args.audio:
            for _ in 'right':
                os.write(master, b'\x1b[D'); pump(.03)
            os.write(master, b' '); pump(.5); hold(1.4)
            assert draft.read_text() == 'left right', f'Hold changed the draft: {draft.read_text()!r}'
            assert '▁' in screen().split('repeat-cadence hold detection')[-1], 'Missing listening indicator'
            player = subprocess.Popen(['paplay', '--device='+sink, str(audio)])
            try:
                hold(7)
            finally:
                if player.poll() is None:
                    player.terminate()
                player.wait(timeout=5)
            # Stop repeats without an explicit release; final speech must arrive at the native caret.
            until(lambda: 'americans' in draft.read_text().lower(), 30)
            assert draft.read_text().startswith('left ') and draft.read_text().endswith('right'), 'Draft boundaries lost'
            print(f'PASS: {args.provider}, held Space, microphone recording, release and transcription in the middle of the native draft', flush=True)
    finally:
        os.close(master)
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGTERM)
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
