# -*- coding: utf-8 -*-
"""
一体化本地服务：静态页面 + 孔位优化桥接（同源，默认 http://127.0.0.1:8765）

这样"打开页面"和"能点孔位优化"是同一件事：
  - 只要通过 serve.bat 打开，页面与 /optimize 一定同时可用，不会出现"忘了启动 bridge"
  - 端点： GET  /health   GET /log   POST /optimize   其余路径按静态文件返回
CLI：serve.bat [FILE [A|B|S]] [FILE2 [A|B|S]]，或用 --file/--slot 显式指定；
     自动打开 index.html?url=/file?path=... 让前端导入数据，便于自动化验证。
环境变量：VIEWER_PORT（默认 8765）、HOLEOPT_EXE / HOLEOPT_PROJECT / HOLEOPT_DATA / HOLEOPT_TIMEOUT
"""
import argparse
import base64
import json
import mimetypes
import os
import queue
import shlex
import shutil
import sys
import threading
import urllib.parse
import webbrowser
from http.server import ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)   # bridge.py 与本文件同目录

import bridge as opt   # noqa: E402  （服务端模块统一在 server/ 下）

PORT = int(os.environ.get('VIEWER_PORT', '8765'))
ROOT = os.path.dirname(HERE)   # 静态资源根 = 3DViewer/
IMPORT_QUEUE = queue.Queue()   # 运行时 stdin / CLI -> 页面 的导入命令
SCENARIO_DATA = None
SCENARIO_OUT = None
SCENARIO_EXIT = False

r"""静态资源的 MIME 必须【硬编码】，不能用 mimetypes.guess_type 直接猜。

Windows 上 Python 的 mimetypes 会读注册表，而 HKEY_CLASSES_ROOT\.js 常被写成
text/plain —— 结果是 .js 以 text/plain 返回。

`<script src>` 对此是宽容的（没有 nosniff 就照跑），所以页面一直"看着正常"；
但 Worker 里的 importScripts() **强制要求 JavaScript MIME**，否则直接抛
"NetworkError: The script ... failed to load"。
表现极具迷惑性：Worker 建得出来、主线程完全流畅，但配准一个进度都不回报，
按钮一直停在「运行 ICP」——整条线程静默失效。"""

MIME_FIX = {
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.css': 'text/css',
    '.html': 'text/html',
    '.htm': 'text/html',
    '.json': 'application/json',
    '.wasm': 'application/wasm',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.map': 'application/json',
}


def guess_ctype(full):
    """先查硬编码表，再退回 mimetypes（其余类型注册表不影响）"""
    ext = os.path.splitext(full)[1].lower()
    if ext in MIME_FIX:
        return MIME_FIX[ext]
    return mimetypes.guess_type(full)[0] or 'application/octet-stream'


class Handler(opt.Handler):
    server_version = 'ViewerServe/1.0'

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path == '' or path == '/':
            path = '/index.html'

        if path.startswith('/health'):
            self._json(200, {
                'ok': True,
                'exe': opt.EXE,
                'exists': os.path.isfile(opt.EXE),
                'data': opt.DATA_ROOT,
                'search': opt.SEARCH_ROOTS,
                'port': PORT,
                'mode': 'same-origin',
                'log': opt.LOG_PATH,
                'lastError': opt.LAST_ERROR
            })
            return

        if path.startswith('/file'):
            return self._serve_file()

        if path.startswith('/commands'):
            cmds = []
            while True:
                try:
                    cmds.append(IMPORT_QUEUE.get_nowait())
                except queue.Empty:
                    break
            self._json(200, {'commands': cmds})
            return

        if path.startswith('/scenario'):
            self._json(200, SCENARIO_DATA or {'steps': []})
            return

        if path.startswith('/log') or path.startswith('/locate'):
            return opt.Handler.do_GET(self)

        self._serve_static(path)

    def _serve_file(self):
        """按绝对路径回读数据文件（供「载入历史」重开用）。

        只接受本机请求，路径必须落在 opt.SEARCH_ROOTS 之内；
        以流式方式发出，避免把几百 MB 的文件整体读进内存。
        """
        if self.client_address[0] not in ('127.0.0.1', '::1'):
            self._json(403, {'error': 'only localhost'})
            return

        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        raw = urllib.parse.unquote((q.get('path') or [''])[0])
        full = opt.servable_path(raw)
        if not full:
            self._json(404, {'error': 'not allowed or not found', 'path': raw})
            return

        ctype = guess_ctype(full)
        try:
            size = os.path.getsize(full)
        except OSError:
            self._json(500, {'error': 'stat failed'})
            return

        self.send_response(200)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(size))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        try:
            with open(full, 'rb') as fh:
                shutil.copyfileobj(fh, self.wfile, 1 << 20)
        except Exception:
            pass        # 客户端中途取消

    def _serve_static(self, path):
        rel = urllib.parse.unquote(path).lstrip('/')
        full = os.path.normpath(os.path.join(ROOT, rel))
        if not full.startswith(ROOT) or not os.path.isfile(full):
            self.send_error(404, 'Not Found')
            return

        try:
            with open(full, 'rb') as fh:
                data = fh.read()
        except Exception:
            self.send_error(500, 'Read error')
            return

        ctype = guess_ctype(full)
        if ctype.startswith('text/') or ctype in ('application/javascript',
                                                  'application/json'):
            ctype += '; charset=utf-8'

        self.send_response(200)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-cache')
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        if path not in ('/artifact', '/scenario-result'):
            return opt.Handler.do_POST(self)
        if self.client_address[0] not in ('127.0.0.1', '::1'):
            self._json(403, {'error': 'only localhost'})
            return
        try:
            length = int(self.headers.get('Content-Length') or 0)
            payload = json.loads(self.rfile.read(length).decode('utf-8'))
        except Exception as ex:
            self._json(400, {'error': str(ex)})
            return

        if path == '/artifact':
            name = os.path.basename(payload.get('name') or 'shot.png')
            raw = payload.get('data') or ''
            try:
                blob = base64.b64decode(raw.split(',')[-1])
            except Exception as ex:
                self._json(400, {'error': str(ex)})
                return
            full = os.path.join(SCENARIO_OUT or ROOT, name)
            with open(full, 'wb') as fh:
                fh.write(blob)
            print('[ARTIFACT] %s (%d bytes)' % (full, len(blob)))
            self._json(200, {'ok': True, 'path': full})
            return

        full = os.path.join(SCENARIO_OUT or ROOT, 'report.json')
        with open(full, 'w', encoding='utf-8') as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
        print('[SCENARIO] report -> %s' % full)
        self._json(200, {'ok': True, 'path': full})
        if SCENARIO_EXIT:
            threading.Timer(0.2, self.server.shutdown).start()


def parse_cli(argv):
    """解析 'serve.bat FILE [SLOT] [FILE2 [SLOT2]]' 与 --file/--slot 形式。"""
    p = argparse.ArgumentParser(description='Start 3DViewer and optionally import files')
    p.add_argument('rest', nargs='*', help='[FILE [A|B|S]] [FILE2 [A|B|S]]')
    p.add_argument('--file', dest='file1', default=None)
    p.add_argument('--slot', dest='slot1', default='A')
    p.add_argument('--file2', dest='file2', default=None)
    p.add_argument('--slot2', dest='slot2', default='B')
    p.add_argument('--scenario', dest='scenario', default=None)
    p.add_argument('--out', dest='out', default=None)
    p.add_argument('--scenario-exit', action='store_true')
    p.add_argument('--no-browser', action='store_true')
    ns = p.parse_args(argv)

    paths, slots = [], []
    for item in ns.rest:
        up = item.upper()
        if up in ('A', 'B', 'S'):
            slots.append(up)
        else:
            paths.append(item)

    def slot_at(i, fallback):
        return slots[i] if i < len(slots) else fallback

    return {
        'file1': (paths[0] if paths else ns.file1),
        'slot1': slot_at(0, ns.slot1),
        'file2': (paths[1] if len(paths) > 1 else ns.file2),
        'slot2': slot_at(1, ns.slot2),
        'scenario': ns.scenario,
        'out': ns.out,
        'scenario_exit': ns.scenario_exit,
        'no_browser': ns.no_browser or os.environ.get('VIEWER_NOBROWSER') == '1'
    }


def servable_or_warn(raw):
    """把 CLI 路径规范成 /file 可回读的绝对路径；失败时返回 None 并提示。"""
    if not raw:
        return None
    full = os.path.abspath(raw)
    real = opt.servable_path(full)
    if not real:
        print('[WARN] Cannot import %s' % full)
        print('       Use a supported extension under: %s' % ', '.join(opt.SEARCH_ROOTS))
    return real


def enqueue_import(raw, slot):
    """把命令行路径放入待导入队列；返回是否成功。"""
    real = servable_or_warn(raw)
    if not real:
        return False
    IMPORT_QUEUE.put({'path': real, 'slot': slot or 'A'})
    print('[IMPORT] queued %s -> %s' % (real, slot or 'A'))
    return True


def stdin_watcher():
    """服务运行期间仍可在同一个 cmd 里输入 load 命令。"""
    print('Commands: load <path> [A|B|S] | help')
    while True:
        try:
            line = sys.stdin.readline()
        except Exception:
            return
        if not line:
            return
        parts = shlex.split(line.strip(), posix=False)
        if not parts:
            continue
        cmd = parts[0].strip('"').lower()
        if cmd in ('help', '?'):
            print('Commands: load <path> [A|B|S] | help')
        elif cmd in ('load', 'import'):
            if len(parts) < 2:
                print('[WARN] usage: load "<path>" [A|B|S]')
                continue
            path = parts[1].strip('"')
            slot = parts[2].strip('"').upper() if len(parts) > 2 else 'A'
            enqueue_import(path, slot if slot in ('A', 'B', 'S') else 'A')
        else:
            print('[WARN] unknown command: %s' % parts[0])


def load_scenario(raw):
    """读取 JSON 场景，并把 load 步骤的路径规范成服务端可回读的绝对路径。"""
    full = os.path.abspath(raw)
    with open(full, 'r', encoding='utf-8') as fh:
        data = json.load(fh)
    for step in data.get('steps', []):
        if step.get('op') != 'load':
            continue
        real = servable_or_warn(step.get('file') or step.get('path'))
        if not real:
            step['error'] = 'path not servable'
            continue
        step['path'] = real
    return data


def print_banner(url, cli):
    exe_ok = os.path.isfile(opt.EXE)
    print('=' * 60)
    print('3DViewer local server')
    print('  URL      : %s' % url)
    print('  Optimize : %s' % ('ready' if exe_ok else 'NOT READY (exe not found)'))
    print('  Data     : %s' % opt.DATA_ROOT)
    print('  Log      : %s' % opt.LOG_PATH)
    print('  Import   : %s' % (cli.get('file1') or 'none'))
    print('  Scenario : %s -> %s' % (cli.get('scenario') or 'none', SCENARIO_OUT or '-'))
    print('  Command  : load "<path>" [A|B|S]  (type in this window)')
    print('  Browser  : %s' % ('manual (--no-browser)' if cli.get('no_browser') else 'auto-open in ~0.8s'))
    print('  Stop     : close this window')
    print('=' * 60)


def main():
    global SCENARIO_DATA, SCENARIO_OUT, SCENARIO_EXIT
    cli = parse_cli(sys.argv[1:])
    base = 'http://127.0.0.1:%d/index.html' % PORT
    params = {'demo': 'cli'}

    if cli.get('scenario'):
        SCENARIO_DATA = load_scenario(cli['scenario'])
        SCENARIO_OUT = os.path.abspath(cli.get('out') or
                                       os.path.dirname(os.path.abspath(cli['scenario'])))
        os.makedirs(SCENARIO_OUT, exist_ok=True)
        SCENARIO_EXIT = bool(cli.get('scenario_exit'))
        params['scenario'] = '/scenario'

    f1 = servable_or_warn(cli.get('file1'))
    if f1:
        params['url'] = '/file?path=' + f1
        params['slot'] = cli.get('slot1') or 'A'
    f2 = servable_or_warn(cli.get('file2'))
    if f2:
        params['url2'] = '/file?path=' + f2
        params['slot2'] = cli.get('slot2') or 'B'

    url = base + ('?' + urllib.parse.urlencode(params) if len(params) > 1 else '')
    opt.log('==== viewer + bridge (same origin) ====', console=False)
    opt.log('  url : %s' % url, console=False)
    opt.log('  exe : %s  exists=%s' % (opt.EXE, os.path.isfile(opt.EXE)), console=False)
    opt.log('  data: %s' % opt.DATA_ROOT, console=False)
    print_banner(url, cli)
    try:
        sys.stdin.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass
    threading.Thread(target=stdin_watcher, daemon=True).start()
    if not cli.get('no_browser'):
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()


if __name__ == '__main__':
    main()
