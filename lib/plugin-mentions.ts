import "server-only";

import { verifyUser } from "@/lib/auth-server";
import { getDb } from "@/lib/db";
import { isCareersPluginAdded } from "@/lib/careers-plugin";
import {
  HIREUO_HANDLE,
  findMentionHandles,
  handleMatchesPlugin,
  removeMentions,
} from "@/lib/plugin-handles";

/**
 * Chat @mentions: "@gmail what is my recent mail" or "@hireuo any new jobs".
 * Mentions are matched against the signed-in user's own plugins only.
 */

export type MentionOutcome = {
  /** The question with the @tokens removed. */
  query: string;
  /** Connected MCP plugins that were mentioned. */
  pluginIds: string[];
  /** True when @hireuo was mentioned and the account has added it. */
  hireuo: boolean;
  /** Messages about mentioned plugins that could not be used (shown above the answer). */
  notes: string[];
};

export type MentionResult =
  | { kind: "none" }
  | { kind: "reply"; answer: string }
  | { kind: "mention"; mention: MentionOutcome };

// Handles that guests get a sign-in message for. Any other @word is left as ordinary text.
const GUEST_RESERVED = new Set<string>([HIREUO_HANDLE, "gmail"]);

type PluginRow = { id: string; name: string; status: string };

export async function resolveMentions(request: Request, rawQuery: string): Promise<MentionResult> {
  const handles = findMentionHandles(rawQuery);
  if (!handles.length) return { kind: "none" };

  const user = await verifyUser(request).catch(() => null);
  if (!user?.userId) {
    return handles.some((handle) => GUEST_RESERVED.has(handle))
      ? { kind: "reply", answer: "Sign in to use your plugins in chat with @." }
      : { kind: "none" };
  }

  let rows: PluginRow[] = [];
  const db = getDb();
  if (db) {
    try {
      rows = (await db`
        select id, name, status
        from xedrion_plugin_connections
        where account_id = ${user.userId}
      `) as unknown as PluginRow[];
    } catch (error) {
      console.error("Plugin mention lookup failed:", error);
    }
  }

  const consumed: string[] = [];
  const pluginIds: string[] = [];
  const notes: string[] = [];
  let hireuo = false;

  for (const handle of handles) {
    if (handle === HIREUO_HANDLE) {
      consumed.push(handle);
      const added = await isCareersPluginAdded(user.userId).catch(() => false);
      if (added) hireuo = true;
      else notes.push("hireuo isn't added to your account yet. Add it in Plug-in, then try again.");
      continue;
    }

    const matches = rows.filter((row) => handleMatchesPlugin(handle, row.name));
    // Not one of the user's plugins: leave it in the text as ordinary words.
    if (!matches.length) continue;

    consumed.push(handle);
    const active = matches.filter((row) => row.status === "connected");
    if (!active.length) {
      notes.push(matches[0].name + " is turned off. Enable it in Plug-in, then try again.");
      continue;
    }
    for (const row of active) {
      if (!pluginIds.includes(row.id)) pluginIds.push(row.id);
    }
  }

  if (!consumed.length) return { kind: "none" };

  // Nothing usable was mentioned: explain instead of answering from the web.
  if (!hireuo && !pluginIds.length) {
    return { kind: "reply", answer: notes.join(" ") };
  }

  const query = removeMentions(rawQuery, consumed);
  if (!query) {
    const first = consumed[0];
    return {
      kind: "reply",
      answer: "Tell @" + first + " what you need, for example: \"@" + first + " what is new?\"",
    };
  }

  return { kind: "mention", mention: { query, pluginIds, hireuo, notes } };
}