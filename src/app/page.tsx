"use client";

import { useEffect, useState } from "react";
import EntryGate, { type JoinedUser } from "@/components/EntryGate";
import { installAudioUnlockListeners } from "@/lib/audio-unlock";
import { guestName } from "@/lib/guest";
import PartyShell from "@/components/PartyShell";
import Aurora from "@/components/Aurora";
import { AudioLines } from "lucide-react";

const LS_USER = "vibe_user_v1";

/** Password-less join used by free entry. Returns the user, or null. */
async function tryFreeJoin(name: string): Promise<JoinedUser | null> {
  try {
    const res = await fetch("/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "join", name }),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok && data.user) return data.user as JoinedUser;
  } catch {
    /* network hiccup — caller falls back to the gate */
  }
  return null;
}

/** Is the host running open house right now? (One unauthenticated peek.) */
async function roomAdmitsWalkIns(): Promise<boolean> {
  try {
    const res = await fetch("/api/state", { cache: "no-store" });
    const snap = await res.json();
    return snap?.party?.isFreeEntry === true && snap?.party?.isOpen === true;
  } catch {
    return false;
  }
}

export default function Page() {
  const [status, setStatus] = useState<"boot" | "gate" | "party">("boot");
  const [user, setUser] = useState<JoinedUser | null>(null);

  // Installed before anything is clickable so the very first interaction
  // (even the "Join the party" press) counts as the audio unlock gesture.
  useEffect(() => {
    installAudioUnlockListeners();
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const raw = localStorage.getItem(LS_USER);
        if (!raw) {
          // No identity on this browser. If the host has opened the room
          // to free entry, walk straight in — no gate, no password.
          if (await roomAdmitsWalkIns()) {
            const joined = await tryFreeJoin(guestName());
            if (cancelled) return;
            if (joined) {
              localStorage.setItem(LS_USER, JSON.stringify(joined));
              setUser(joined);
              setStatus("party");
              return;
            }
          }
          if (!cancelled) setStatus("gate");
          return;
        }
        const stored = JSON.parse(raw) as JoinedUser;
        // verify the user still exists (host may have wiped the room)
        const res = await fetch(`/api/state?u=${stored.id}`, { cache: "no-store" });
        const snap = await res.json();
        if (cancelled) return;
        if (snap.you) {
          setUser({ id: snap.you.id, name: snap.you.name, isAdmin: snap.you.isAdmin, color: snap.you.color });
          setStatus("party");
          return;
        }
        localStorage.removeItem(LS_USER);
        // Identity was wiped, but the room is open house: walk straight
        // back in under the same name instead of asking for a password.
        if (snap.party?.isFreeEntry === true && snap.party?.isOpen === true) {
          const joined = await tryFreeJoin(stored.name || guestName());
          if (cancelled) return;
          if (joined) {
            localStorage.setItem(LS_USER, JSON.stringify(joined));
            setUser(joined);
            setStatus("party");
            return;
          }
        }
        setStatus("gate");
      } catch {
        if (!cancelled) setStatus("gate");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleJoined = (u: JoinedUser) => {
    localStorage.setItem(LS_USER, JSON.stringify(u));
    setUser(u);
    setStatus("party");
  };

  const handleLeft = () => {
    localStorage.removeItem(LS_USER);
    setUser(null);
    setStatus("gate");
  };

  if (status === "boot") {
    return (
      <main className="relative flex min-h-dvh items-center justify-center">
        <Aurora />
        <div className="relative z-10 flex flex-col items-center gap-4">
          <AudioLines className="h-10 w-10 animate-breathe text-fuchsia-400" />
          <p className="font-display text-xs uppercase tracking-[0.5em] text-zinc-500">
            tuning the deck
          </p>
        </div>
      </main>
    );
  }

  if (status === "party" && user) {
    return <PartyShell me={user} onLeft={handleLeft} onMe={(u) => { localStorage.setItem(LS_USER, JSON.stringify(u)); setUser(u); }} />;
  }

  return <EntryGate onJoined={handleJoined} />;
}
