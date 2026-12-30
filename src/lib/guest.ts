/**
 * Throwaway display names for free-entry walk-ins.
 *
 * When the host opens the room to free entry there is no name form either —
 * guests enter on page load — so the app invents a friendly name and keeps
 * it per browser (localStorage) so a reload or a room wipe reuses the same
 * identity instead of spawning a new guest every time.
 */

const LS_GUEST_NAME = "vibe_guest_name";

const THINGS = ["Neon", "Cosmic", "Velvet", "Lucky", "Disco", "Turbo", "Mellow", "Electric"];
const ANIMALS = ["Fox", "Owl", "Panda", "Tiger", "Comet", "Wave", "Star", "Bear"];

/** The remembered guest name for this browser, invented on first use. */
export function guestName(): string {
  try {
    const existing = localStorage.getItem(LS_GUEST_NAME);
    if (existing) return existing;
  } catch {
    /* storage unavailable — fall through to a fresh name */
  }
  const name = `${THINGS[Math.floor(Math.random() * THINGS.length)]}${
    ANIMALS[Math.floor(Math.random() * ANIMALS.length)]
  }${10 + Math.floor(Math.random() * 90)}`;
  try {
    localStorage.setItem(LS_GUEST_NAME, name);
  } catch {
    /* ignore storage restrictions */
  }
  return name;
}
