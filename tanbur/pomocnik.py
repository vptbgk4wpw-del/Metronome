#!/usr/bin/env python3
"""Tanbur — pomocnik na komputer: pobiera wideo z linku (yt-dlp) i podaje je stronie.

    python3 tanbur/pomocnik.py            start i otwarcie strony w Chrome
    python3 tanbur/pomocnik.py --no-open  sam serwer

Działa tylko na tym komputerze (127.0.0.1). Tylko biblioteka standardowa, Python 3.8+.
"""
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PORT = int(os.environ.get('TANBUR_PORT', '8765'))
HOME = Path(os.environ.get('TANBUR_HOME', str(Path.home() / '.tanbur')))
PAGE = f'http://localhost:{PORT}/tanbur/'
TYPES = {'.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg'}
lock = threading.Lock()


class Problem(Exception):
    def __init__(self, code, text):
        super().__init__(text)
        self.code = code


def tool():
    """Ścieżka do yt-dlp; przy pierwszym użyciu pobiera oficjalny plik z GitHuba."""
    if os.environ.get('TANBUR_YTDLP'):
        return Path(os.environ['TANBUR_YTDLP'])
    system, arm = platform.system(), platform.machine().lower() in ('arm64', 'aarch64')
    name = {'Darwin': 'yt-dlp_macos', 'Windows': 'yt-dlp.exe'}.get(system, 'yt-dlp_linux_aarch64' if arm else 'yt-dlp_linux')
    path = HOME / name
    if not path.exists():
        print('Pobieram yt-dlp (tylko raz, ok. 40 MB)…', flush=True)
        HOME.mkdir(parents=True, exist_ok=True)
        part = path.with_suffix('.part')
        r = subprocess.run(['curl', '-fsSL', '--retry', '3', '-o', str(part), 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/' + name])
        if r.returncode:
            raise Problem('setup', 'Nie udało się pobrać yt-dlp. Sprawdź połączenie z internetem.')
        part.chmod(0o755)
        part.replace(path)
    return path


def explain(err):
    low = err.lower()
    if 'keychain' in low or 'could not find chrome cookies' in low or 'failed to decrypt' in low:
        return Problem('cookies', 'Nie udało się odczytać logowania z Chrome.')
    if any(k in low for k in ('login', 'log in', 'sign in', 'cookies', 'rate-limit', 'empty media response')):
        return Problem('login', 'Serwis wymaga zalogowania.')
    if 'unsupported url' in low or 'is not a valid url' in low:
        return Problem('url', 'Pod tym linkiem nie ma wideo, które umiem pobrać.')
    if 'private' in low or 'unavailable' in low or 'not available' in low:
        return Problem('gone', 'To wideo jest prywatne albo już niedostępne.')
    last = [x for x in err.strip().splitlines() if x.strip()]
    return Problem('fail', 'Nie udało się pobrać: ' + (re.sub(r'^ERROR:\s*', '', last[-1])[:200] if last else 'nieznany błąd'))


def download(url, cookies, folder):
    """Pobiera jedno wideo do folderu, zwraca (plik, tytuł)."""
    args = ['-f', 'b[ext=mp4][vcodec^=avc1]/b[ext=mp4]/b', '--no-playlist', '--playlist-items', '1', '--max-filesize', '500M',
            '--no-warnings', '--no-progress', '--socket-timeout', '20', '--retries', '3', '--ignore-config',
            '-o', str(Path(folder) / 'wideo.%(ext)s'), '--print', 'after_move:%(title)s']
    if cookies:
        args += ['--cookies-from-browser', 'chrome']
    exe = tool()

    def run():
        try:
            return subprocess.run([str(exe)] + args + ['--', url], capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=600)
        except subprocess.TimeoutExpired:
            raise Problem('fail', 'Pobieranie trwało zbyt długo.')

    r = run()
    if r.returncode and explain(r.stderr).code == 'fail' and exe.parent == HOME and time.time() - exe.stat().st_mtime > 86400:
        # serwisy często się zmieniają: spróbuj raz z nowszą wersją
        subprocess.run([str(exe), '-U'], capture_output=True, timeout=300)
        os.utime(exe)
        r = run()
    files = [p for p in Path(folder).glob('wideo.*') if p.suffix != '.part']
    if r.returncode or not files:
        sys.stderr.write(r.stderr)
        raise explain(r.stderr)
    title = (r.stdout.strip().splitlines() or ['wideo'])[-1].strip()
    return files[0], title[:120] or 'wideo'


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, '.js': 'text/javascript', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml'}

    def __init__(self, *a, **k):
        super().__init__(*a, directory=str(ROOT), **k)

    def log_message(self, *a):
        pass

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def reply(self, status, data):
        body = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        # tylko ten komputer: obca domena wskazująca na 127.0.0.1 nie przejdzie
        if (self.headers.get('Host') or '').rsplit(':', 1)[0] not in ('localhost', '127.0.0.1'):
            return self.reply(403, {'error': 'host'})
        u = urllib.parse.urlsplit(self.path)
        if not u.path.startswith('/api/'):
            return super().do_GET()
        # własny nagłówek: inne strony otwarte w przeglądarce nie mogą go wysłać bez zgody serwera
        if self.headers.get('X-Tanbur') != '1':
            return self.reply(403, {'error': 'header'})
        if u.path == '/api/ping':
            return self.reply(200, {'tanbur': True})
        if u.path != '/api/fetch':
            return self.reply(404, {'error': 'path'})
        q = urllib.parse.parse_qs(u.query)
        url = q.get('url', [''])[0].strip()
        if not re.match(r'^https?://[^\s]+$', url):
            return self.reply(400, {'error': 'url', 'text': 'To nie jest link.'})
        with tempfile.TemporaryDirectory(prefix='tanbur-') as tmp:
            try:
                with lock:
                    print('Pobieram', url, flush=True)
                    path, title = download(url, q.get('cookies') == ['1'], tmp)
            except Problem as e:
                print(' ', e, flush=True)
                return self.reply(502, {'error': e.code, 'text': str(e)})
            self.send_response(200)
            self.send_header('Content-Type', TYPES.get(path.suffix.lower(), 'application/octet-stream'))
            self.send_header('Content-Length', str(path.stat().st_size))
            self.send_header('X-Title', urllib.parse.quote(title))
            self.end_headers()
            try:
                with open(path, 'rb') as f:
                    shutil.copyfileobj(f, self.wfile)
                print('  gotowe:', title, flush=True)
            except (BrokenPipeError, ConnectionResetError):
                pass


def show():
    if platform.system() == 'Darwin' and subprocess.run(['open', '-a', 'Google Chrome', PAGE], capture_output=True).returncode == 0:
        return
    webbrowser.open(PAGE)


def running():
    try:
        req = urllib.request.Request(f'http://127.0.0.1:{PORT}/api/ping', headers={'X-Tanbur': '1'})
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=2) as r:
            return json.load(r).get('tanbur') is True
    except (OSError, ValueError):
        return False


def main():
    opening = '--no-open' not in sys.argv
    if running():
        print('Tanbur już działa:', PAGE)
        return show() if opening else None
    try:
        server = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    except OSError as e:
        sys.exit(f'Nie mogę użyć portu {PORT}: {e}')
    print(f'Tanbur działa: {PAGE}\nZostaw to okno otwarte. Zamknięcie okna wyłącza pobieranie z linków.', flush=True)
    if opening:
        show()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
