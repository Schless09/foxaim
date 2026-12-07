/** Pure matching for hand-off detection (no I/O, unit tested). */

const normalize = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * True when `body` is a message the engine sent: a campaign message, an InMail
 * (sent as "subject\n\nbody"), or a connection note echoed back when the
 * invitation is accepted. Whitespace differences are ignored.
 */
export function isEngineMessage(body: string, sent: { rendered_message: string | null; rendered_subject: string | null }[]): boolean {
  const b = normalize(body);
  // The engine never sends an empty message, so an empty outbound message is a
  // person sending an attachment or voice note from LinkedIn: a hand-off.
  if (!b) return false;
  return sent.some((j) => {
    if (!j.rendered_message) return false;
    const m = normalize(j.rendered_message);
    if (b === m) return true;
    return j.rendered_subject != null && b === normalize(`${j.rendered_subject} ${j.rendered_message}`);
  });
}
