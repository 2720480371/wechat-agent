"""Invented SQLite data only, never discovers a real account."""
import hashlib
import json
from pathlib import Path
import sqlite3
import sys
import uuid
import zstandard
from datetime import datetime, timezone

root = Path(sys.argv[1])
for folder in ['contact', 'session', 'message', 'favorite', 'sns']:
    (root / folder).mkdir(parents=True, exist_ok=True)
(root / 'snapshot-manifest.json').write_text(json.dumps({'snapshot_id':str(uuid.uuid4()), 'account_username':'product_test_self','captured_at':datetime.now(timezone.utc).isoformat()}), encoding='utf-8')
with sqlite3.connect(root / 'contact/contact.db') as c:
    c.execute('CREATE TABLE contact(username TEXT,nick_name TEXT)')
    c.executemany('INSERT INTO contact VALUES(?,?)',[('product_test_owner','测试联系人'),('private_other','其他联系人')])
with sqlite3.connect(root / 'session/session.db') as c:
    c.execute('CREATE TABLE SessionTable(username TEXT)')
    c.execute('INSERT INTO SessionTable VALUES(?)',('product_test_owner',))
with sqlite3.connect(root / 'message/message_0.db') as c:
    table='Msg_'+hashlib.md5(b'product_test_owner').hexdigest()
    c.execute(f'CREATE TABLE {table}(local_type INTEGER,create_time INTEGER,message_content BLOB,compress_content BLOB)')
    c.executemany(f'INSERT INTO {table} VALUES(?,?,?,?)',[(1,1793220000,'青岚订单本周三到货',None),(49,1793220200,None,zstandard.ZstdCompressor().compress('<msg><appmsg><title>报价单</title><des>含税合计 980 元</des><refermsg><content>之前的报价</content></refermsg></appmsg></msg>'.encode()))])
with sqlite3.connect(root / 'favorite/favorite.db') as c:
    c.execute('CREATE TABLE fav_db_item(type INTEGER,update_time INTEGER,content TEXT)')
    c.execute('INSERT INTO fav_db_item VALUES(1,1793220000,?)',('<favitem><title>测试收藏</title><desc>青岚项目笔记</desc></favitem>',))
with sqlite3.connect(root / 'sns/sns.db') as c:
    c.execute('CREATE TABLE SnsTimeLine(tid INTEGER,user_name TEXT,create_time INTEGER,content TEXT)')
    c.execute('INSERT INTO SnsTimeLine VALUES(1,?,1793220000,?)',('product_test_owner','<TimelineObject><contentDesc>测试朋友圈正文</contentDesc></TimelineObject>'))
