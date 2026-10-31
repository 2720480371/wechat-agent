import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { atomicJson, readJson } from "../protocol/session.js";

export interface Activity {
  id: string;
  time: number;
  accountId: string;
  peerId: string;
  messageId?: string;
  stage:
    | "received"
    | "ignored"
    | "queued"
    | "model"
    | "tool"
    | "sent"
    | "cancelled"
    | "model_failed"
    | "tool_failed"
    | "send_failed"
    | "draft"
    | "receive_failed";
  detail: string;
  result?: unknown;
}
export class ActivityStore {
  rows: Activity[];
  constructor(readonly file: string) {
    this.rows = existsSync(file) ? (readJson(file) as Activity[]) : [];
  }
  add(row: Omit<Activity, "id" | "time">) {
    const item = { id: randomUUID(), time: Date.now(), ...row };
    this.rows.push(item);
    this.rows = this.rows.slice(-1000);
    atomicJson(this.file, this.rows);
    return item;
  }
}
