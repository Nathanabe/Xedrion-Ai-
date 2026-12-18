/**
 * Pure helpers for @mentions of plugins in chat (@gmail, @hireuo).
 * No server imports, so the browser and the API route share the same rules.
 */

export const HIREUO_HANDLE = "hireuo";
export const MAX_MENTIONS = 5;

// "@name" at the start of the text or after whitespace or "(", ending at whitespace, punctuation or the end.
// A mention must follow whitespace, so "me@gmail.com" is never treated as a mention.
const MENTION_PATTERN = /(^|[\s(])@([a-z0-9][a-z0-9_-]{0,39})(?=$|[\s,.:;!?)])/gi;

/** "Gmail" -> "gmail", "My workspace tools" -> "my-workspace-tools". */
export function pluginHandle(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

/** True when the typed handle is the plugin's handle, or the start of it ("gmail" matches "gmail-work"). */
export function handleMatchesPlugin(handle: string, pluginName: string): boolean {
  const slug = pluginHandle(pluginName);
  return Boolean(slug) && (slug === handle || slug.startsWith(handle + "-"));
}

/** Lower-case handles found in the text, without duplicates. */
export function findMentionHandles(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(MENTION_PATTERN)) {
    const handle = match[2].toLowerCase();
    if (!found.includes(handle)) found.push(handle);
    if (found.length >= MAX_MENTIONS) break;
  }
  return found;
}

/** Removes only the listed handles from the text and tidies the spacing. */
export function removeMentions(text: string, handles: string[]): string {
  if (!handles.length) return text.trim();
  return text
    .replace(MENTION_PATTERN, (whole: string, lead: string, handle: string) =>
      handles.includes(handle.toLowerCase()) ? lead : whole,
    )
    .replace(/[ \t]{2,}/g, " ")
    .replace(/^[\s,.:;!?)-]+/, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}