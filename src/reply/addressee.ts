/**
 * When replying to a direct mention, the bot must address the person who
 * mentioned it. The LLM sometimes opens with `@someoneelse` (a different
 * chatter pulled from the CHAT block) — see failure D2. If the reply opens
 * with an @tag naming someone OTHER than the mentioner, rewrite that leading
 * tag to the mentioner. Replies that already address the mentioner, or that
 * don't open with an @tag at all, are returned unchanged.
 *
 * Relay guard (M1): if the mentioner explicitly @-referenced that third party
 * in their OWN message ("@bot tell @B he's wrong"), addressing B is intended —
 * leave it. Pass `originalMessage` so this case isn't clobbered; it defaults to
 * "" (rewrite as before) for callers that don't have it.
 */
export function enforceMentionAddressee(text: string, mentioner: string, originalMessage = ""): string {
  const m = text.match(/^\s*@(\w+)/);
  if (!m) return text;
  const tagged = m[1].toLowerCase();
  if (tagged === mentioner.toLowerCase()) return text;
  // Escape the captured login before building the RegExp (logins are
  // [A-Za-z0-9_] so this is belt-and-suspenders, but keep it injection-safe).
  const escaped = tagged.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`@${escaped}\\b`, "i").test(originalMessage)) return text;
  return text.replace(/^\s*@\w+/, `@${mentioner}`);
}
