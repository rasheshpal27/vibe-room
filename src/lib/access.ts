/**
 * Who may walk through the door — the pure rules behind POST /api/auth.
 *
 * Kept free of IO and secrets so the whole matrix (host key, party password,
 * free entry, closed room, unconfigured server) can be unit tested without a
 * database. The route does the credential checks and hands the booleans in.
 *
 * Precedence (guests): not-configured → wrong password → closed room.
 * Free entry skips the password entirely but never resurrects a closed room:
 * ending the party still locks everyone out, host included by key only.
 * A host carrying the admin password is never subject to any of it.
 */

export interface JoinAttempt {
  /** Caller presented the host password (checked by the route). */
  asAdmin: boolean;
  /** Room is in free-entry mode (host toggled it from the admin dock). */
  freeEntry: boolean;
  /** Room doors are open (false after the host ends the party). */
  isOpen: boolean;
  /** Both server secrets are set. */
  authConfigured: boolean;
  /** The party password presented matched (checked by the route). */
  partyPasswordOk: boolean;
}

export type JoinDenial =
  | "not-configured"
  | "wrong-password"
  | "closed";

export interface JoinVerdict {
  allowed: boolean;
  /** Why not, when `allowed` is false. */
  denial?: JoinDenial;
  /**
   * True when a password was actually being checked, so the caller should
   * apply the auth rate limit. Free-entry guest joins are exempt: they are
   * anonymous page loads, often many behind one office NAT.
   */
  passwordWasChecked: boolean;
}

export function decideJoin(attempt: JoinAttempt): JoinVerdict {
  if (attempt.asAdmin) {
    return { allowed: true, passwordWasChecked: true };
  }

  const passwordWasChecked = !attempt.freeEntry;

  if (!attempt.freeEntry && !attempt.authConfigured) {
    return { allowed: false, denial: "not-configured", passwordWasChecked };
  }
  if (!attempt.freeEntry && !attempt.partyPasswordOk) {
    return { allowed: false, denial: "wrong-password", passwordWasChecked };
  }
  if (!attempt.isOpen) {
    return { allowed: false, denial: "closed", passwordWasChecked };
  }
  return { allowed: true, passwordWasChecked };
}
