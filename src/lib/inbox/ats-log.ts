import "server-only";
/** Logs a reply or an answer to every ATS the workspace uses (Ashby, Dover, Atlas). Never throws. */
import { logger } from "@/lib/logger";
import { logReplyToAshby } from "./ashby-log";
import { logReplyToDover } from "./dover-log";
import { logReplyToAtlas } from "@/lib/atlas/reply-log";

export async function logReplyToAts(a: { conversationId: string; direction: "inbound" | "outbound"; messageKey: string; text: string; at: string; intent?: string | null }): Promise<void> {
  await Promise.all([
    logReplyToAshby(a).catch((e) => logger.warn("inbox.ashby_log_failed", { conversationId: a.conversationId, error: (e as Error).message })),
    logReplyToDover(a).catch((e) => logger.warn("inbox.dover_log_failed", { conversationId: a.conversationId, error: (e as Error).message })),
    logReplyToAtlas(a).catch((e) => logger.warn("inbox.atlas_log_failed", { conversationId: a.conversationId, error: (e as Error).message })),
  ]);
}
