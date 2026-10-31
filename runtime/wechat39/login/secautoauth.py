"""SecAutoAuth (cgi 763) — the second login step that follows ManualAuth.

Captured 3.9 login (analysis/wechat39/evidence/login_capture.json, 10-27):
ManualAuth's Pack cookie (T1) is never accepted on the long link; the client
immediately sends `/cgi-bin/micromsg-bin/secautoauth` with T1 and the
AutoAuthKey from the ManualAuth response, and the server answers with a NEW
Pack cookie (T2) that the long link then accepts (getprofile, NewSync).

Request layout mirrors the classic PC AutoAuth protobuf
(tmp/refs/wechat7016/WeChat.Core/Protocol/Protos2.cs: AutoAuthRequest,
AutoAuthRsaReqData, AutoAuthAesReqData).  That reference's ManualAuth
messages match the fields this project already sends to 3.9 byte-for-byte
(see manualauth.py), so the same field numbers are used here:

  AutoAuthRsaReqData 2:{1:16, 2:SessionKey} 3:{1:713, 2:{1:57, 2:ECDH pub}}
  AutoAuthAesReqData 1:BaseRequest 2:BaseAuthReqInfo 3:AutoAuthKey
                     5:softtype XML 6:0 8:signature 9:hostname 10:OS
                     11:"zh_CN" 12:"8" 13:1 15:ExtSpamInfo

The response is the same UnifyAuthResponse as ManualAuth; its AuthParam
carries the next ECDH key, the re-encrypted SessionKey and AutoAuthKey, and
the Pack header carries the longlink token.
"""
import wire39
import manualauth

PATH = "/cgi-bin/micromsg-bin/secautoauth"
# 3.9 WXCGIUrl resolver: secautoauth -> 763.
CGI = 763


def base_request(uin, session_key, scene=2):
    """BaseRequest for a logged-in session: field 1 is the real SessionKey."""
    version = wire39.VERSION
    if version & 0x80000000:
        version |= 0xFFFFFFFF00000000
    return (wire39.ld(1, session_key)
            + wire39.fv(2, uin)
            + wire39.ld(3, wire39.DEVICE_ID.encode("ascii"))
            + wire39.fv(4, version)
            + wire39.ld(5, manualauth.OS_TYPE.encode("utf-8"))
            + wire39.fv(6, scene))


def _auto_auth_field(auto_auth_key):
    return wire39.fv(1, len(auto_auth_key)) + wire39.ld(2, auto_auth_key)


def build_request(client, *, session_key, auto_auth_key, uin):
    """AutoAuthRequest for one secautoauth attempt."""
    if len(session_key) != 16:
        raise wire39.WireError("SessionKey must be 16 bytes")
    if not auto_auth_key:
        raise wire39.WireError("AutoAuthKey missing (ManualAuth did not return one)")
    if not uin:
        raise wire39.WireError("AutoAuth needs the ManualAuth uin")
    rsa = (wire39.ld(2, wire39.fv(1, 16) + wire39.ld(2, session_key))
           + wire39.ld(3, wire39.fv(1, manualauth.NID_LOGIN)
                      + wire39.ld(2, wire39.fv(1, len(client.public))
                                 + wire39.ld(2, client.public))))
    device = (wire39.ld(1, base_request(uin, session_key))
              + wire39.ld(2, manualauth.BASE_REQ_INFO)
              + wire39.ld(3, _auto_auth_field(auto_auth_key))
              + wire39.ld(5, manualauth.softinfo_xml().encode("utf-8"))
              + wire39.fv(6, 0)
              + wire39.ld(8, manualauth.process_signature().encode("utf-8"))
              + wire39.ld(9, wire39.DEVICE_NAME.encode("utf-8"))
              + wire39.ld(10, manualauth.OS_TYPE.encode("utf-8"))
              + wire39.ld(11, manualauth.LANG.encode("utf-8"))
              + wire39.ld(12, manualauth.TIMEZONE.encode("utf-8"))
              + wire39.fv(13, manualauth.CHANNEL))
    ccdata = manualauth.ext_spam_data()
    if ccdata:
        device += wire39.ld(15, manualauth.ext_spam_field(ccdata))
    return wire39.ld(1, rsa) + wire39.ld(2, device)


def parse_response(plain, client):
    """uin / next SessionKey / next AutoAuthKey from UnifyAuthResponse."""
    return manualauth.parse_auth_response(plain, client)


def call(proto, *, host, uin, token, port=80, encoder_version=10010):
    return wire39.cgi_call_http(
        CGI, PATH, proto, host=host, port=port, uin=uin, cookie=token,
        encoder_version=encoder_version)
