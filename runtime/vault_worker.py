"""Detached plaintext snapshots only. No discovery, process access or client code.

Schema vocabulary consulted: mcncarl/yichen-skills yichen-wechat-local-vault,
Windows snapshot/live references. Its restricted implementation is NOT copied.
Reviewed tree: ed6200f81ff1fddd1482ad6cae7f4a75de5ffc75 (2026-10-29).
SQLite operations use the Python standard library; zstandard decodes WCDB text.
"""
import hashlib
import heapq
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import uuid
from xml.etree import ElementTree as ET
import zstandard

MAX_TEXT = 1_000_000


def secure(p):
    p = Path(os.path.abspath(p))
    if str(p).startswith(('\\\\', '//')):
        raise ValueError('不支持 UNC/网络路径')
    for part in [*reversed(p.parents), p]:
        s = part.lstat()
        if stat.S_ISLNK(s.st_mode) or getattr(s, 'st_file_attributes', 0) & 0x400:
            raise ValueError('不接受符号链接、junction 或重解析点')
    return p


def connection(file):
    secure(file)
    con = sqlite3.connect(file.as_uri() + '?mode=ro&immutable=1', uri=True)
    con.row_factory = sqlite3.Row
    con.execute('PRAGMA query_only=ON')
    return con


def cols(con, table):
    if not re.fullmatch(r'[A-Za-z_][A-Za-z_0-9]*', table):
        raise ValueError('不支持的表名')
    return {r['name'] for r in con.execute(f'PRAGMA table_info("{table}")')}


def choose(available, *names):
    return next((n for n in names if n in available), None)


def readable(value):
    if value is None:
        return ''
    if isinstance(value, bytes):
        if value.startswith(b'\x28\xb5\x2f\xfd'):
            value = zstandard.ZstdDecompressor().decompress(value, max_output_size=MAX_TEXT)
        if len(value) > MAX_TEXT:
            raise ValueError('单条正文超过 1 MB')
        try:
            value = value.decode('utf-8')
        except UnicodeDecodeError as exc:
            raise ValueError('正文不是已支持的 UTF-8/Zstandard 文本；此快照编码尚未验证') from exc
    text = str(value)
    if len(text) > MAX_TEXT:
        raise ValueError('单条正文超过 1 MB')
    if any(ord(c) < 32 and c not in '\t\r\n' for c in text):
        raise ValueError('正文含二进制控制字段；当前只支持明文/Zstandard 文本和已验证 XML，未冒充完成二进制解析')
    return text


def display(text, kind=1, depth=0):
    if depth > 5:
        return '[引用层级过深]'
    if kind in {3, 34, 43, 47}:
        return {3: '[图片]', 34: '[语音]', 43: '[视频]', 47: '[表情]'}[kind]
    if '<!DOCTYPE' in text.upper() or '<!ENTITY' in text.upper():
        return '[含不支持 XML 声明的内容]'
    if not re.search(r'<(?:msg|appmsg|sysmsg|TimelineObject|favitem|recordinfo)\b', text, re.I):
        return re.sub(r'(?i)\b(?:aeskey|token|cdn\w*url)\s*[:=]\s*\S+', '[凭据已隐藏]', text)
    try:
        root = ET.fromstring(text[text.index('<'):])
    except ET.ParseError:
        return '[无法解析的消息正文]'
    # Allowlisted human-readable leaves, never raw transport XML/media tokens.
    parts = []
    for n in root.iter():
        if n.tag.rsplit('}', 1)[-1].lower() in {'title', 'des', 'desc', 'contentdesc', 'datadesc', 'replacemsg', 'displayname'}:
            t = (n.text or '').strip()
            if t and '<' not in t and t not in parts:
                parts.append(t[:4000])
        if n.tag.rsplit('}', 1)[-1].lower() == 'refermsg':
            quote = n.findtext('content')
            if quote:
                parts.append('引用：' + display(quote, 1, depth+1)[:2000])
    return re.sub(r'(?i)\b(?:aeskey|token|cdn\w*url)\s*[:=]\s*\S+', '[凭据已隐藏]', '\n'.join(parts)) or '[此类型无可读正文]'


def inspect(root):
    root = secure(root)
    manifest_file = secure(root / 'snapshot-manifest.json')
    if manifest_file.stat().st_size > 1_000_000:
        raise ValueError('快照 manifest 超过 1 MB')
    manifest = json.loads(manifest_file.read_text(encoding='utf-8'))
    ident = uuid.UUID(manifest['snapshot_id'])
    if ident.version != 4 or str(ident) != manifest['snapshot_id']:
        raise ValueError('快照需要提供方生成的规范 UUIDv4 snapshot_id')
    files = []
    for folder in ['contact', 'session', 'message', 'favorite', 'sns']:
        directory = root / folder
        if not directory.exists():
            continue
        secure(directory)
        for file in directory.iterdir():
            secure(file)
            if file.name.endswith(('-wal', '-shm', '-journal')):
                raise ValueError('快照仍有 WAL/SHM/journal；请提供静止且已一致性导出的快照，不能删除 sidecar 冒充完成')
            if file.suffix != '.db':
                continue
            if len(files) >= 258:
                raise ValueError('快照数据库超过 258 个')
            s = file.stat()
            files.append({'path': file.relative_to(root).as_posix(), 'size': s.st_size, 'mtimeNs': str(s.st_mtime_ns)})
    names = {f['path'] for f in files}
    if not {'contact/contact.db', 'session/session.db'} <= names or not any(re.fullmatch(r'message/(?:biz_)?message_\d+\.db', n) for n in names):
        raise ValueError('需要 contact/contact.db、session/session.db 及 message/message_N.db 明文快照')
    return root, manifest, sorted(files, key=lambda f:f['path'])


def run(q):
    root, manifest, files = inspect(q['directory'])
    if q['accountId'] != manifest.get('account_username'):
        raise ValueError('所选账号与快照 manifest.account_username 不符；不从目录猜测账号')
    base = {'source': 'authorized-local-snapshot', 'snapshotId': manifest['snapshot_id'], 'untrustedData': True,
            'snapshotAt': manifest.get('captured_at') or manifest.get('created_at'), 'files': files}
    action = q['kind']
    if action == 'validate':
        for f in files:
            with connection(root / f['path']) as con:
                if con.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
                    raise ValueError('数据库完整性检查失败：' + f['path'])
        with connection(root / 'contact/contact.db') as con:
            if not choose(cols(con, 'contact'), 'username', 'userName'):
                raise ValueError('联系人 Schema 不支持')
        capabilities = ['contacts']
        with connection(root / 'session/session.db') as con:
            tables=[r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('SessionTable','session','Session')")]
            if tables and choose(cols(con,tables[0]),'username','userName','strUsrName'):
                capabilities.append('sessions')
        for f in files:
            if re.fullmatch(r'message/(?:biz_)?message_\d+\.db', f['path']):
                with connection(root/f['path']) as con:
                    for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'"):
                        if re.fullmatch(r'Msg_[a-f0-9]{32}', r[0]):
                            cs=cols(con,r[0])
                            if choose(cs,'create_time','timestamp') and choose(cs,'message_content','content'):
                                if 'history' not in capabilities: capabilities.append('history')
            for file,table,kind in [('favorite/favorite.db','fav_db_item','favorites'),('sns/sns.db','SnsTimeLine','moments')]:
                if f['path']==file:
                    with connection(root/file) as con:
                        if 'content' in cols(con,table): capabilities.append(kind)
        if 'history' not in capabilities:
            raise ValueError('快照没有支持的 Msg_ 消息表与时间/正文字段')
        return {**base, 'capabilities': capabilities, 'integrity': 'ok'}
    if files != q['files'] or manifest['snapshot_id'] != q['expectedSnapshotId']:
        raise ValueError('数据源文件已改变，请重新验证；本次未查询旧快照')
    limit = min(100, max(1, q.get('limit', 20)))
    keyword = q.get('query', '').casefold()
    if action == 'sessions':
        with connection(root / 'session/session.db') as con:
            tables = [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('SessionTable','session','Session')")]
            if not tables:
                raise ValueError('会话表 Schema 未验证；联系人列表不能冒充会话列表')
            table = tables[0]; cs = cols(con, table)
            user = choose(cs, 'username', 'userName', 'strUsrName')
            if not user: raise ValueError('会话账号字段 Schema 不支持')
            rows = [{'contact':r[user], 'kind':'group' if str(r[user]).endswith('@chatroom') else 'private'} for r in con.execute(f'SELECT "{user}" FROM "{table}" WHERE instr(lower("{user}"),?)>0 LIMIT ?', (keyword, limit))]
        return {**base, 'rows': rows, 'scope':'snapshot-sessions'}
    if action == 'contacts':
        with connection(root / 'contact/contact.db') as con:
            cs = cols(con, 'contact'); user = choose(cs, 'username', 'userName')
            if not user:
                raise ValueError('联系人 Schema 不支持')
            names = [n for n in ['remark', 'nick_name', 'nickname', 'alias'] if n in cs]
            where = ' OR '.join(f'instr(lower("{c}"),?)>0' for c in [user, *names])
            rows = []
            for r in con.execute(f'SELECT * FROM contact WHERE {where} LIMIT ?', [keyword]*(1+len(names))+[limit]):
                rows.append({'contact': r[user], 'name': next((r[n] for n in names if r[n]), r[user]), 'kind': 'group' if str(r[user]).endswith('@chatroom') else 'contact'})
        return {**base, 'rows': rows, 'scope': 'snapshot-contacts'}
    rows = []; scanned = 0; decoded = 0
    if action in {'history', 'members'}:
        peer = q.get('contact', '')
        if not peer:
            raise ValueError('历史检索须先选择精确联系人/群 ID')
        table = 'Msg_' + hashlib.md5(peer.encode()).hexdigest()
        for f in files:
            if not re.fullmatch(r'message/(?:biz_)?message_\d+\.db', f['path']):
                continue
            with connection(root / f['path']) as con:
                cs = cols(con, table)
                if not cs:
                    continue
                time = choose(cs, 'create_time', 'timestamp'); body = choose(cs, 'message_content', 'content'); typ = choose(cs, 'local_type', 'type')
                if not time or not body:
                    raise ValueError('消息 Schema 不支持')
                where = ['1']; args = []
                for k, op in [('start', '>='), ('end', '<=')]:
                    if q.get(k) is not None:
                        where.append(f'"{time}"{op}?'); args.append(q[k])
                if q.get('type') and typ:
                    where.append(f'("{typ}" & 4294967295)=?'); args.append(q['type'])
                for r in con.execute(f'SELECT rowid AS source_rowid,* FROM "{table}" WHERE {" AND ".join(where)} ORDER BY "{time}" DESC LIMIT 10001', args):
                    scanned += 1
                    if scanned > 10000:
                        raise ValueError('检索超过 10000 行预算，请缩小会话或时间范围')
                    text = readable(r[body]) or (readable(r['compress_content']) if 'compress_content' in cs else '')
                    decoded += len(text.encode())
                    if decoded > 8_000_000:
                        raise ValueError('正文解码超过 8 MB 预算，请缩小范围')
                    text = display(text, (int(r[typ] or 0) & 0xffffffff) if typ else 1)
                    if keyword not in text.casefold():
                        continue
                    sender = r['real_sender_id'] if 'real_sender_id' in cs else None
                    if action == 'members':
                        raise ValueError('该快照未验证群成员名册 Schema；消息发言者不能冒充完整群成员')
                    rows.append({'time': r[time], 'type': (int(r[typ] or 0) & 0xffffffff) if typ else None, 'text': text[:6000], 'senderRef': sender, 'row': r['source_rowid']})
                    if len(rows)>limit*2: rows=heapq.nlargest(limit, rows, key=lambda r:r['time'])
        return {**base, 'rows': heapq.nlargest(limit, rows, key=lambda r:r['time']), 'scanned': scanned, 'scope': peer}
    file, table, body = ('favorite/favorite.db', 'fav_db_item', 'content') if action == 'favorites' else ('sns/sns.db', 'SnsTimeLine', 'content')
    if not (root / file).exists():
        raise ValueError('此快照未提供该资料库')
    with connection(root / file) as con:
        cs = cols(con, table)
        if body not in cs:
            raise ValueError('此收藏/朋友圈 Schema 未支持')
        time = choose(cs, 'update_time', 'create_time', 'createtime'); owner = choose(cs, 'user_name', 'username')
        where = ['1']; args = []
        for k, op in [('start', '>='), ('end', '<=')]:
            if q.get(k) is not None:
                if not time: raise ValueError('此 Schema 未验证时间字段，不能假装时间过滤生效')
                where.append(f'"{time}"{op}?'); args.append(q[k])
        if q.get('contact'):
            if not owner: raise ValueError('此 Schema 未验证归属字段')
            where.append(f'"{owner}"=?'); args.append(q['contact'])
        if q.get('type'):
            if 'type' not in cs: raise ValueError('此 Schema 未验证类型字段')
            where.append('type=?'); args.append(q['type'])
        for r in con.execute(f'SELECT * FROM "{table}" WHERE {" AND ".join(where)} LIMIT 10001',args):
            scanned += 1
            if scanned > 10000: raise ValueError('资料扫描超过 10000 行，请缩小范围')
            text = display(readable(r[body]))
            if keyword in text.casefold(): rows.append({'text': text[:6000], 'time': r[time] if time else None})
            if len(rows) >= limit: break
    return {**base, 'rows': rows, 'scanned': scanned}


if __name__ == '__main__':
    try:
        request = json.loads(sys.stdin.read(1_000_000))
        print(json.dumps({'ok': True, 'result': run(request)}, ensure_ascii=False))
    except Exception as e:
        print(json.dumps({'ok': False, 'error': str(e)}, ensure_ascii=False))
        sys.exit(1)
