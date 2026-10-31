import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { atomicJson, readJson } from "@napcat-wechat/core";
import type { IncomingMessage } from "node:http";

export class AdminAuth {
  readonly token: string;
  private session = randomBytes(32).toString("hex");
  constructor(file: string) {
    this.token = existsSync(file)
      ? (readJson(file) as { token: string }).token
      : randomBytes(24).toString("hex");
    if (!existsSync(file)) atomicJson(file, { token: this.token });
  }
  matches(actual: string, expected = this.token) {
    const a = Buffer.from(actual),
      b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  authorized(req: IncomingMessage) {
    return (
      this.matches(
        req.headers.authorization?.replace(/^Bearer\s+/i, "") ?? "",
      ) ||
      this.matches(
        /(?:^|;\s*)napcat_admin=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] ??
          "",
        this.session,
      )
    );
  }
  cookie() {
    return `napcat_admin=${this.session}; HttpOnly; SameSite=Strict; Path=/`;
  }
}
