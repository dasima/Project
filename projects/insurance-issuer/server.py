import argparse
import json
import re
import sqlite3
import sys
import webbrowser
from contextlib import closing
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit
from zipfile import BadZipFile

from policy import ROOT, ValidationError, create_workbook, fee_cents, normalize, template_image, uppercase_fee


HOST = '127.0.0.1'
CHINA_TIME = timezone(timedelta(hours=8))
RECORD_PATH = re.compile(r'/api/records/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(/xlsx)?')
RECORD_COLUMNS = 'id, status, version, payload, updated_at, issued_at, total_cents'
STATIC = {
    '/': ('index.html', 'text/html; charset=utf-8'),
    '/app.js': ('app.js', 'text/javascript; charset=utf-8'),
    '/styles.css': ('styles.css', 'text/css; charset=utf-8'),
}


class RequestError(Exception):
    def __init__(self, status, message):
        self.status = status
        super().__init__(message)


def connect(database):
    connection = sqlite3.connect(database, timeout=10)
    connection.row_factory = sqlite3.Row
    return connection


def init_db(database):
    database.parent.mkdir(parents=True, exist_ok=True)
    with closing(connect(database)) as connection:
        connection.executescript('''
            CREATE TABLE IF NOT EXISTS records (
                id TEXT PRIMARY KEY,
                status TEXT NOT NULL CHECK (status IN ('draft', 'issued')),
                version INTEGER NOT NULL,
                payload TEXT NOT NULL,
                number_key TEXT NOT NULL,
                search_text TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                issued_at TEXT,
                total_cents INTEGER,
                workbook BLOB
            );
            CREATE UNIQUE INDEX IF NOT EXISTS records_issued_number
                ON records(number_key) WHERE status = 'issued';
            CREATE INDEX IF NOT EXISTS records_by_date ON records(updated_at DESC, id);
        ''')


def record_json(row, *, summary=False):
    payload = json.loads(row['payload'])
    if summary:
        payload = {key: payload[key] for key in ('number', 'holder', 'plate', 'vin')}
    result = {
        'id': row['id'], 'status': row['status'], 'version': row['version'], 'data': payload,
        'updatedAt': row['updated_at'], 'issuedAt': row['issued_at'], 'totalCents': row['total_cents'],
    }
    if not summary and row['total_cents'] is not None:
        result['uppercaseFee'] = uppercase_fee(row['total_cents'])
    return result


def find_record(connection, record_id):
    return connection.execute(f'SELECT {RECORD_COLUMNS} FROM records WHERE id = ?', (record_id,)).fetchone()


def save_record(connection, record_id, request):
    if not isinstance(request, dict) or request.get('action') not in ('draft', 'issue'):
        raise RequestError(400, '请选择保存草稿或生成单据。')
    version = request.get('version')
    if type(version) is not int or version < 0:
        raise RequestError(400, '单据版本有误。')
    issuing = request['action'] == 'issue'
    data = normalize(request.get('data'), issuing=issuing)
    number = data['number'].casefold()
    if not issuing and not any(value for key, value in data.items() if key != 'region'):
        raise RequestError(400, '请先填写服务单资料。')

    with connection:
        connection.execute('BEGIN IMMEDIATE')
        existing = find_record(connection, record_id)
        if existing and existing['status'] == 'issued':
            if issuing and data == json.loads(existing['payload']):
                return record_json(existing)
            raise RequestError(409, '此单据已生成。请在出单记录中打开最新版本。')
        if (existing['version'] if existing else 0) != version:
            if existing and not issuing and data == json.loads(existing['payload']):
                return record_json(existing)
            raise RequestError(409, '此草稿已在另一个页面更新。请在出单记录中重新打开。')

        if issuing and connection.execute(
            "SELECT 1 FROM records WHERE status = 'issued' AND number_key = ?", (number,)
        ).fetchone():
            raise ValidationError({'number': '此服务单号已生成，请核对后重新填写。'})

        now = datetime.now(CHINA_TIME).isoformat(timespec='milliseconds')
        search = '\n'.join(data[key].casefold() for key in ('number', 'holder', 'owner', 'plate', 'vin'))
        connection.execute('''
            INSERT INTO records VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET status=excluded.status, version=excluded.version,
                payload=excluded.payload, number_key=excluded.number_key, search_text=excluded.search_text,
                updated_at=excluded.updated_at, issued_at=excluded.issued_at,
                total_cents=excluded.total_cents, workbook=excluded.workbook
        ''', (record_id, 'issued' if issuing else 'draft', version + 1,
              json.dumps(data, ensure_ascii=False), number, search, now, now if issuing else None,
              fee_cents(data) if issuing else None, create_workbook(data) if issuing else None))
        return record_json(find_record(connection, record_id))


def list_records(connection, params):
    query = params.get('q', [''])[0][:120].strip().casefold()
    status = params.get('status', [''])[0]
    if status not in ('draft', 'issued', ''):
        raise RequestError(400, '记录筛选状态有误。')
    try:
        page = max(1, min(1_000_000, int(params.get('page', ['1'])[0])))
    except ValueError:
        raise RequestError(400, '记录页码有误。') from None

    where = "WHERE (? = '' OR status = ?) AND instr(search_text, ?) > 0"
    arguments = (status, status, query)
    connection.execute('BEGIN')
    total = connection.execute(f'SELECT count(*) FROM records {where}', arguments).fetchone()[0]
    page_size = 15
    pages = max(1, (total + page_size - 1) // page_size)
    page = min(page, pages)
    rows = connection.execute(
        f'SELECT {RECORD_COLUMNS} FROM records {where} ORDER BY updated_at DESC, id LIMIT ? OFFSET ?',
        (*arguments, page_size, (page - 1) * page_size),
    )
    return {'items': [record_json(row, summary=True) for row in rows], 'total': total, 'page': page, 'pages': pages}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def respond(self, status, content_type, content, *, disposition=None):
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(content)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
        self.send_header('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'")
        if disposition:
            self.send_header('Content-Disposition', disposition)
        self.end_headers()
        self.wfile.write(content)

    def send_json(self, status, content):
        self.respond(status, 'application/json; charset=utf-8', json.dumps(content, ensure_ascii=False).encode('utf-8'))

    def check_request(self):
        expected_host = f'{HOST}:{self.server.server_port}'
        if self.headers.get('Host') != expected_host:
            raise RequestError(403, '请使用工作台的本机地址。')
        if self.path.startswith('/api/') and self.headers.get('X-Issuer-Request') != '1':
            raise RequestError(403, '请在出单工作台内操作。')
        if self.headers.get('Origin', f'http://{expected_host}') != f'http://{expected_host}':
            raise RequestError(403, '请在出单工作台内操作。')

    def read_json(self):
        try:
            size = int(self.headers.get('Content-Length', '0'))
            if not 0 < size <= 40_000:
                raise RequestError(413, '服务单资料过长。')
            if self.headers.get_content_type() != 'application/json':
                raise RequestError(415, '服务单资料格式有误。')
            return json.loads(self.rfile.read(size).decode('utf-8'))
        except ValueError:
            raise RequestError(400, '服务单资料格式有误。') from None

    def route(self):
        self.check_request()
        location = urlsplit(self.path)
        path = location.path
        if self.command == 'GET' and path == '/template-image.png':
            self.respond(200, 'image/png', template_image())
            return
        if self.command == 'GET' and path in STATIC:
            name, content_type = STATIC[path]
            self.respond(200, content_type, (ROOT / name).read_bytes())
            return

        match = RECORD_PATH.fullmatch(path)
        with closing(connect(self.server.database)) as connection:
            if path == '/api/records' and self.command == 'GET':
                self.send_json(200, list_records(connection, parse_qs(location.query)))
            elif match and not match[2] and self.command == 'PUT':
                self.send_json(200, save_record(connection, match[1], self.read_json()))
            elif match and self.command == 'GET':
                self.get_record(connection, match[1], bool(match[2]))
            else:
                raise RequestError(404, '未找到该页面或记录。')

    def get_record(self, connection, record_id, download):
        row = find_record(connection, record_id)
        if not row:
            raise RequestError(404, '未找到该服务单。')
        if not download:
            self.send_json(200, record_json(row))
            return
        if row['status'] != 'issued':
            raise RequestError(404, '请先生成服务单。')
        number = json.loads(row['payload'])['number']
        safe_number = re.sub(r'[<>:"/\\|?*\x00-\x1f]', '_', number)
        filename = quote(f'机动车安全服务单_{safe_number}.xlsx')
        workbook = connection.execute('SELECT workbook FROM records WHERE id = ?', (record_id,)).fetchone()[0]
        self.respond(200, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', workbook,
                     disposition=f"attachment; filename=service-order.xlsx; filename*=UTF-8''{filename}")

    def handle_request(self):
        try:
            self.route()
        except ValidationError as error:
            self.send_json(422, {'message': str(error), 'fields': error.fields})
        except RequestError as error:
            self.send_json(error.status, {'message': str(error)})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except (OSError, sqlite3.Error) as error:
            print(type(error).__name__, file=sys.stderr)
            self.send_json(500, {'message': '暂时无法读取或保存单据，请重试。'})

    do_GET = handle_request
    do_PUT = handle_request


def main():
    parser = argparse.ArgumentParser(description='机动车安全服务出单工作台')
    parser.add_argument('--port', type=int, default=8765)
    parser.add_argument('--db', type=Path, default=ROOT / 'data' / 'records.sqlite3')
    parser.add_argument('--no-browser', action='store_true')
    args = parser.parse_args()
    try:
        template_image()
    except FileNotFoundError:
        parser.exit(1, '请将原版《机动车安全服务单模板.xlsx》复制到项目目录并命名为 template.xlsx。\n')
    except (BadZipFile, KeyError):
        parser.exit(1, 'template.xlsx 的格式和原版模板不匹配，请检查文件。\n')
    init_db(args.db)
    try:
        server = ThreadingHTTPServer((HOST, args.port), Handler)
    except OSError as error:
        if args.port != 8765 or (error.errno != 98 and getattr(error, 'winerror', None) != 10048):
            raise
        server = ThreadingHTTPServer((HOST, 0), Handler)
    with server:
        server.database = args.db
        url = f'http://{HOST}:{server.server_port}'
        print(f'出单工作台 {url}\n关闭此窗口可退出。', flush=True)
        if not args.no_browser:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == '__main__':
    main()
