import { z } from 'zod';

const Skills = z.array(z.string().max(4096)).max(8);
export const DraftSchema = z.object({
  text: z.string().max(32000).default(''),
  skillPaths: Skills.default([]),
  pending: z.object({ id: z.string().uuid(), prompt: z.string().max(32000), skills: Skills }).strict().optional(),
}).strict();
const ViewSchema = z.object({
  selected: z.string().uuid().nullable().default(null),
  workspaceId: z.union([z.literal(''), z.string().uuid()]).default(''),
  agent: z.enum(['codex', 'claude']).default('codex'),
  mode: z.enum(['read-only', 'workspace-write']).default('read-only'),
}).strict();
export type ChatDraft = z.infer<typeof DraftSchema>;
export type ChatView = z.infer<typeof ViewSchema>;
type LocalStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const prefix = 'workbench-chat-v1:';
export function readChatView(storage: LocalStore): ChatView {
  const raw = storage.getItem(prefix + 'view');
  return ViewSchema.parse(raw ? JSON.parse(raw) : {});
}
export function saveChatView(storage: LocalStore, view: ChatView) { storage.setItem(prefix + 'view', JSON.stringify(view)); }
export function readChatDraft(storage: LocalStore, key: string): ChatDraft {
  const raw = storage.getItem(prefix + 'draft:' + key);
  return DraftSchema.parse(raw ? JSON.parse(raw) : {});
}
export function saveChatDraft(storage: LocalStore, key: string, draft: ChatDraft) {
  if (!draft.text && !draft.skillPaths.length && !draft.pending) storage.removeItem(prefix + 'draft:' + key);
  else storage.setItem(prefix + 'draft:' + key, JSON.stringify(draft));
}
export function acknowledgeDraft(draft: ChatDraft): ChatDraft {
  if (!draft.pending) return draft;
  return {
    text: draft.text === draft.pending.prompt ? '' : draft.text,
    skillPaths: JSON.stringify(draft.skillPaths) === JSON.stringify(draft.pending.skills) ? [] : draft.skillPaths,
  };
}
