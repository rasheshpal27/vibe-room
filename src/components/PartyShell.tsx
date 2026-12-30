"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  AudioLines,
  Crown,
  Disc3,
  Gauge,
  ListMusic,
  LogOut,
  MessageSquare,
  Search,
  ListX,
  MessageSquareOff,
  Power,
  RotateCcw,
  Radio,
  X,
  LoaderCircle,
  SkipForward,
  MicVocal,
  WifiOff,
  DoorOpen,
} from "lucide-react";
import Aurora from "./Aurora";
import NowPlaying from "./NowPlaying";
import LyricsOverlay from "./LyricsOverlay";
import QueuePanel from "./QueuePanel";
import SearchPanel from "./SearchPanel";
import ChatPanel from "./ChatPanel";
import FloatingReactions, { ReactionBar } from "./FloatingReactions";
import { addClockSample, resetClockSamples } from "@/lib/clock-store";
import {
  connectionStatus,
  nextPollDelayMs,
  shouldForceResyncOnRecovery,
  shouldResetClockOnRecovery,
  POLL_MS_VISIBLE,
  type ConnectionStatus,
} from "@/lib/connection";
import {
  getNetworkProfile,
  initNetworkProfile,
  recordNetworkSample,
  subscribeNetworkProfile,
  toggleDataSaver,
} from "@/lib/network-profile";
import { createTicker, type Ticker } from "@/lib/ticker";
import { isIdempotentAction, postJson } from "@/lib/net";
import { emitRoomEvent } from "@/lib/room-events";
import { applyRoomTheme, extractPaletteFromImage } from "@/lib/palette";
import { REACTION_WINDOW_MS } from "@/lib/reactions";
import { ytThumb, type PartySnapshot, type ReactionDTO } from "@/lib/types";
import type { JoinedUser } from "./EntryGate";

const LS_ADMIN = "vibe_admin_key";
/** Allow slower links to finish a poll before declaring a dead connection. */
const POLL_TIMEOUT_MS = 12000;
/** Keep the merged chat log bounded, exactly like the server window. */
const MAX_CHAT_ROWS = 60;
type Tab = "deck" | "lyrics" | "queue" | "search" | "chat";
type RightTab = "queue" | "search" | "chat";

/**
 * Signature of everything the UI actually renders. `serverNow` and the
 * heartbeat timestamps change on every single poll, so comparing the raw
 * body would never match; ignoring them lets an unchanged room skip the
 * re-render completely (most polls, most of the time).
 */
function renderSignature(d: PartySnapshot): string {
  return JSON.stringify({
    p: d.party,
    n: d.nowPlaying,
    q: d.queue,
    h: d.history.map((x) => x.id),
    u: d.users.map((x) => `${x.id}:${x.name}:${x.isAdmin}:${x.color}`),
    c: d.chat.map((x) => x.id),
    r: d.reactions.map((x) => x.id),
    y: d.you ? `${d.you.id}:${d.you.isAdmin}:${d.you.color}` : null,
  });
}

export default function PartyShell({
  me,
  onLeft,
  onMe,
}: {
  me: JoinedUser;
  onLeft: () => void;
  onMe: (u: JoinedUser) => void;
}) {
  const [snap, setSnap] = useState<PartySnapshot | null>(null);
  const [tab, setTab] = useState<Tab>("deck");
  const [rightTab, setRightTab] = useState<RightTab>("queue");
  // Read straight out of storage: PartyShell only ever mounts on the client
  // (the gate decides), so there is no server render to mismatch.
  const [adminKey, setAdminKey] = useState(() =>
    typeof window === "undefined" ? "" : localStorage.getItem(LS_ADMIN) ?? ""
  );
  const [hostModal, setHostModal] = useState(false);
  const [unreadChat, setUnreadChat] = useState(0);
  const [conn, setConn] = useState<ConnectionStatus>("online");
  const netProfile = useSyncExternalStore(
    subscribeNetworkProfile,
    getNetworkProfile,
    getNetworkProfile
  );
  const netProfileRef = useRef(netProfile);
  /** Reactions this device just sent — floated before the server echoes them. */
  const [localReactions, setLocalReactions] = useState<ReactionDTO[]>([]);
  const lastChatIdRef = useRef(0);
  const seenFirstSnapRef = useRef(false);
  const signatureRef = useRef("");
  const inFlightRef = useRef(false);
  const tabRef = useRef<Tab>("deck");
  const rightTabRef = useRef<RightTab>("queue");
  // Mirrored in an effect rather than during render: the poll reads these to
  // decide whether a new message counts as unread, and a render-phase ref
  // write is exactly what the React compiler forbids.
  useEffect(() => {
    tabRef.current = tab;
    rightTabRef.current = rightTab;
  }, [tab, rightTab]);

  useEffect(() => {
    netProfileRef.current = netProfile;
  }, [netProfile]);

  useEffect(() => initNetworkProfile(), []);

  /* ---------- transport ---------- */
  const snapRef = useRef<PartySnapshot | null>(null);
  const etagRef = useRef("");
  /** Consecutive failed polls. Drives the banner and the backoff. */
  const failuresRef = useRef(0);
  const lastOkAtRef = useRef(0);
  /** Ask for the whole chat window instead of an increment. */
  const needFullChatRef = useRef(true);
  const tickerRef = useRef<Ticker | null>(null);
  const connRef = useRef<ConnectionStatus>("online");

  const isHidden = () =>
    typeof document !== "undefined" && document.visibilityState === "hidden";
  const isOnline = () =>
    typeof navigator === "undefined" || navigator.onLine !== false;

  /** Re-aim the poll timer after every attempt (cadence depends on outcome). */
  const retuneTicker = useCallback(() => {
    tickerRef.current?.setDelay(
      nextPollDelayMs({
        failures: failuresRef.current,
        hidden: isHidden(),
        online: isOnline(),
        slow: netProfileRef.current.slowNetwork,
      })
    );
  }, []);

  useEffect(() => {
    retuneTicker();
  }, [netProfile.slowNetwork, retuneTicker]);

  const markPollOk = useCallback(() => {
    const failures = failuresRef.current;
    const lastOk = lastOkAtRef.current;
    failuresRef.current = 0;
    lastOkAtRef.current = Date.now();
    if (connRef.current !== "online") {
      connRef.current = "online";
      setConn("online");
    }
    /* Back after a real outage: only throw clock samples away after a long
       disconnect, and only nudge the deck back to the timeline if we were
       actually offline/blind long enough for drift to matter. */
    const gapMs = lastOk ? Date.now() - lastOk : 0;
    if (lastOk && shouldResetClockOnRecovery(gapMs)) {
      resetClockSamples();
    }
    if (lastOk && shouldForceResyncOnRecovery(failures, gapMs)) {
      emitRoomEvent({ type: "force-resync" });
    }
  }, []);

  const markPollFailed = useCallback(() => {
    failuresRef.current += 1;
    const next = connectionStatus(failuresRef.current, isOnline());
    if (next !== connRef.current) {
      connRef.current = next;
      setConn(next);
    }
  }, []);

  const refresh = useCallback(async () => {
    // One request at a time: on a slow link, overlapping 1s polls pile up
    // and every one of them costs the server a snapshot query.
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    const t0 = typeof performance !== "undefined" ? performance.now() : 0;
    try {
      const since = needFullChatRef.current ? 0 : lastChatIdRef.current;
      const url =
        `/api/state?u=${me.id}` + (since > 0 ? `&chatSince=${since}` : "");
      const headers: Record<string, string> = {};
      // Conditional request: most polls describe a room where nothing
      // changed, and those come back as an empty 304.
      if (etagRef.current && snapRef.current) {
        headers["If-None-Match"] = etagRef.current;
      }

      const res = await fetch(url, {
        cache: "no-store",
        headers,
        signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
      });
      const t1 = typeof performance !== "undefined" ? performance.now() : 0;

      // Every poll is a free NTP sample: the server stamps its own clock on
      // the response (header, so a 304 carries it too).
      const serverNow = Number(res.headers.get("X-Server-Now"));
      if (Number.isFinite(serverNow) && serverNow > 0) {
        addClockSample(t0, t1, serverNow);
      }

      if (res.status === 304) {
        recordNetworkSample(t1 - t0, true);
        markPollOk();
        return;
      }
      if (!res.ok) {
        recordNetworkSample(t1 - t0, false);
        markPollFailed();
        return;
      }
      recordNetworkSample(t1 - t0, true);

      etagRef.current = res.headers.get("ETag") ?? "";
      const data = (await res.json()) as PartySnapshot;
      if (!data.you) {
        onLeft();
        return;
      }
      if (data.you.isAdmin !== me.isAdmin) {
        onMe({ ...me, isAdmin: data.you.isAdmin, color: data.you.color });
      }

      /* ---- chat: merge the increment the server sent ---- */
      const previous = snapRef.current;
      let chat = data.chat;
      if (data.chatDelta) {
        const known = previous?.chat ?? [];
        if (data.chatMaxId < lastChatIdRef.current) {
          // The log was cleared out from under us (host wiped the chat).
          needFullChatRef.current = true;
          lastChatIdRef.current = 0;
          chat = data.chat;
        } else {
          chat = data.chat.length
            ? [...known, ...data.chat].slice(-MAX_CHAT_ROWS)
            : known;
        }
      } else {
        needFullChatRef.current = false;
      }
      const merged: PartySnapshot = data.chatDelta ? { ...data, chat } : data;

      const newestChatId = chat.length ? chat[chat.length - 1].id : 0;
      if (newestChatId > lastChatIdRef.current) {
        const prevMax = lastChatIdRef.current;
        lastChatIdRef.current = newestChatId;
        const onChat = tabRef.current === "chat" || rightTabRef.current === "chat";
        if (seenFirstSnapRef.current && !onChat) {
          const fresh = chat.filter((c) => c.id > prevMax).length;
          setUnreadChat((n) => n + fresh);
        }
      }

      // Skip the re-render when nothing visible actually changed.
      const sig = renderSignature(merged);
      if (sig !== signatureRef.current || !seenFirstSnapRef.current) {
        signatureRef.current = sig;
        snapRef.current = merged;
        setSnap(merged);
      } else {
        snapRef.current = merged;
      }
      seenFirstSnapRef.current = true;
      markPollOk();
    } catch {
      recordNetworkSample(POLL_TIMEOUT_MS, false);
      markPollFailed();
    } finally {
      inFlightRef.current = false;
      retuneTicker();
    }
  }, [markPollFailed, markPollOk, me, onLeft, onMe, retuneTicker]);

  const refreshRef = useRef(refresh);
  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  /* ---------- the poll loop ----------
     A hidden tab keeps polling, slowly. YouTube goes right on playing audio
     in a background tab, but a client that stops polling never finds out the
     song ended — the music simply stops for that listener, and after 90s of
     no heartbeat they drop out of the room entirely. The timer itself lives
     in a Web Worker because window timers in a hidden page are clamped (and
     eventually throttled to once a minute) by Chrome. */
  useEffect(() => {
    const tick = () => {
      void refreshRef.current();
    };
    const ticker = createTicker(tick, POLL_MS_VISIBLE);
    tickerRef.current = ticker;
    tick();

    const wake = () => {
      ticker.setDelay(
        nextPollDelayMs({
          failures: failuresRef.current,
          hidden: document.visibilityState === "hidden",
          online: navigator.onLine !== false,
          slow: netProfileRef.current.slowNetwork,
        })
      );
      void refreshRef.current();
    };
    const goOffline = () => {
      failuresRef.current = Math.max(failuresRef.current, 1);
      connRef.current = "offline";
      setConn("offline");
    };

    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);
    window.addEventListener("offline", goOffline);
    return () => {
      ticker.stop();
      tickerRef.current = null;
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
      window.removeEventListener("offline", goOffline);
    };
  }, []);

  // Opening chat is a click, not a synchronisation problem — the two chat
  // buttons clear the badge themselves, and this guard keeps it at zero for
  // as long as the panel is on screen.
  const chatOpen = tab === "chat" || rightTab === "chat";
  const unreadBadge = chatOpen ? 0 : unreadChat;

  const isAdmin = !!adminKey;

  const playerAction = useCallback(
    async (action: string, extra: Record<string, unknown> = {}) => {
      /* `ended`, `duration` and `unplayable` are idempotent on the server
         (they are keyed to a queue id) and they are the reports the room
         cannot afford to lose: a dropped `ended` leaves everyone sitting on
         a finished song until the overdue sweep rescues them. Retry those
         once; a dropped pause is just a pause. */
      await postJson(
        "/api/player",
        { action, adminKey, ...extra },
        { retry: isIdempotentAction(action) }
      );
      await refresh();
    },
    [adminKey, refresh]
  );

  const adminAction = useCallback(
    async (action: string) => {
      await fetch("/api/admin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, adminKey }),
      });
      if (action === "endParty") {
        onLeft();
        return;
      }
      await refresh();
    },
    [adminKey, refresh, onLeft]
  );

  const leave = async () => {
    await fetch("/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "leave", userId: me.id }),
    }).catch(() => undefined);
    onLeft();
  };

  const goDiscover = useCallback(() => {
    setTab("search");
    setRightTab("search");
  }, []);

  /* ---------- floating reactions ---------- */
  const sendReaction = useCallback(
    (emoji: string) => {
      // Float it instantly on this device; the poll will bring everyone
      // else's copy about a second later.
      const localId = -Date.now();
      setLocalReactions((prev) => [
        ...prev.slice(-8),
        {
          id: localId,
          userId: me.id,
          emoji,
          userName: me.name,
          userColor: me.color,
          atMs: Date.now(),
        },
      ]);
      window.setTimeout(() => {
        setLocalReactions((prev) => prev.filter((r) => r.id !== localId));
      }, REACTION_WINDOW_MS);
      void postJson("/api/chat", {
        userId: me.id,
        kind: "reaction",
        content: emoji,
      });
    },
    [me]
  );

  const playing = snap?.party.isPlaying && snap?.nowPlaying;
  const queueCount = snap?.queue.length ?? 0;
  const nowVideoId = snap?.nowPlaying?.videoId ?? "";

  /* ---------- per-track colour theming ----------
     The dominant colour of the artwork becomes the room's accent, so the
     aurora and the glows change with every song. Entirely best effort: a
     blocked image or a tainted canvas just keeps the default violet. */
  useEffect(() => {
    if (!nowVideoId) {
      applyRoomTheme(null);
      return;
    }
    let cancelled = false;
    extractPaletteFromImage(ytThumb(nowVideoId)).then((theme) => {
      if (!cancelled) applyRoomTheme(theme);
    });
    return () => {
      cancelled = true;
    };
  }, [nowVideoId]);

  /* ---------- keyboard shortcuts ---------- */
  // Mirrored through an effect, not assigned during render: the React
  // compiler (rightly) rejects ref writes in the render path.
  const shortcutsRef = useRef({
    isAdmin: false,
    playing: false,
    goDiscover,
    playerAction,
  });
  useEffect(() => {
    shortcutsRef.current = {
      isAdmin,
      playing: !!playing,
      goDiscover,
      playerAction,
    };
  }, [isAdmin, playing, goDiscover, playerAction]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (
        el &&
        (el.tagName === "INPUT" ||
          el.tagName === "TEXTAREA" ||
          el.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const { isAdmin: host, playing: isPlaying, ...rest } = shortcutsRef.current;

      switch (e.key) {
        case " ":
        case "k":
          if (!host) return;
          e.preventDefault();
          void rest.playerAction(isPlaying ? "pause" : "resume");
          return;
        case "ArrowLeft":
          if (!host) return;
          e.preventDefault();
          emitRoomEvent({ type: "seek-by", seconds: -5 });
          return;
        case "ArrowRight":
          if (!host) return;
          e.preventDefault();
          emitRoomEvent({ type: "seek-by", seconds: 5 });
          return;
        case "n":
          if (!host) return;
          e.preventDefault();
          void rest.playerAction("skip");
          return;
        case "m":
          e.preventDefault();
          emitRoomEvent({ type: "toggle-mute" });
          return;
        case "/":
          e.preventDefault();
          rest.goDiscover();
          emitRoomEvent({ type: "focus-search" });
          return;
        case "r":
          // "I think I'm out of sync" — re-anchor the clock and snap the deck.
          e.preventDefault();
          emitRoomEvent({ type: "force-resync" });
          void refreshRef.current();
          return;
        default:
          return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const visibleReactions = [
    ...localReactions,
    ...(snap?.reactions ?? []).filter((r) => r.userId !== me.id),
  ];

  return (
    <main className="grain relative flex h-dvh flex-col overflow-hidden">
      <Aurora live={!!playing} />

      {/* ---------- connection banner ----------
           Polling errors used to be swallowed in silence, so a dead link
           looked exactly like a quiet room. */}
      {conn !== "online" && (
        <div className="pointer-events-none fixed inset-x-0 top-[4.2rem] z-50 flex justify-center px-3">
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-auto flex items-center gap-2 rounded-full border border-amber-300/25 bg-[#17120a]/92 px-4 py-2 text-[11px] font-semibold text-amber-200 shadow-[0_12px_40px_rgba(0,0,0,0.55)] backdrop-blur-xl"
          >
            {conn === "offline" ? (
              <>
                <WifiOff className="h-3.5 w-3.5" />
                You are offline. The song keeps playing — the room will catch
                up the moment you are back.
              </>
            ) : (
              <>
                <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                Reconnecting to the room…
              </>
            )}
          </div>
        </div>
      )}

      {/* ---------- header ---------- */}
      <header className="z-40 shrink-0 border-b border-white/5 bg-[#050509]/70 backdrop-blur-xl">
        <div className="mx-auto flex h-14 max-w-[1720px] items-center gap-4 px-4 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500 via-fuchsia-500 to-cyan-400">
              <AudioLines className="h-4.5 w-4.5 text-white" strokeWidth={2.4} />
            </div>
            <span className="hidden font-display text-sm font-bold tracking-tight sm:block">
              vibe<span className="text-fuchsia-400">·</span>room
            </span>
          </div>

          {/* live status */}
          <div className="flex items-center gap-2">
            {playing ? (
              <span className="flex items-center gap-1.5 rounded-full border border-red-400/30 bg-red-500/10 px-3 py-1 text-[10px] font-bold uppercase tracking-[0.2em] text-red-300">
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-400 opacity-75" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-red-400" />
                </span>
                On air
              </span>
            ) : (
              <span className="flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-3 py-1 text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400">
                <Radio className="h-3 w-3" />
                Standby
              </span>
            )}
            {snap?.party.isFreeEntry && (
              <span
                title="Free entry is on — guests walk straight in, no password needed"
                className="hidden items-center gap-1.5 rounded-full border border-emerald-400/30 bg-emerald-500/10 px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.2em] text-emerald-300 sm:flex"
              >
                <DoorOpen className="h-3 w-3" />
                Free entry
              </span>
            )}
            {(snap?.party.playCount ?? 0) > 0 && (
              <span className="hidden items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.2em] text-zinc-400 md:flex">
                <Disc3 className="h-3 w-3" />
                {snap?.party.playCount} played
              </span>
            )}
          </div>

          <div className="ml-auto flex items-center gap-2.5">
            {/* listeners */}
            <div className="hidden items-center -space-x-2 sm:flex">
              {(snap?.users ?? []).slice(0, 6).map((u) => (
                <div
                  key={u.id}
                  title={u.name}
                  className="flex h-7 w-7 items-center justify-center rounded-full border-2 border-[#0b0b13] text-[10px] font-bold text-black/80"
                  style={{ backgroundColor: u.color }}
                >
                  {u.name.slice(0, 1).toUpperCase()}
                </div>
              ))}
              <span className="ml-3.5 text-xs font-medium text-zinc-400">
                {snap?.users.length ?? 0} in room
              </span>
            </div>

            <button
              type="button"
              onClick={() => toggleDataSaver()}
              aria-pressed={netProfile.dataSaver}
              title={
                netProfile.dataSaver
                  ? "Data Saver ON — low video quality, single stream & lighter polling. Click to return to Auto."
                  : netProfile.slowNetwork
                    ? "Smooth mode active (slow network detected) — widening drift tolerance & pausing background preloads. Click to lock Data Saver ON."
                    : "Auto sync mode — switches to smooth playback if your connection slows down. Click to turn Data Saver ON."
              }
              className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition ${
                netProfile.dataSaver
                  ? "border-emerald-400/40 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/20"
                  : netProfile.slowNetwork
                    ? "border-cyan-400/35 bg-cyan-500/12 text-cyan-200 hover:bg-cyan-500/20"
                    : "border-white/10 bg-white/5 text-zinc-300 hover:border-white/25 hover:text-white"
              }`}
            >
              <Gauge className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">
                {netProfile.dataSaver
                  ? "Data saver"
                  : netProfile.slowNetwork
                    ? "Smooth"
                    : "Saver"}
              </span>
            </button>

            {!isAdmin && (
              <button
                onClick={() => setHostModal(true)}
                className="flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-semibold text-zinc-300 transition hover:border-amber-300/40 hover:text-amber-200"
              >
                <Crown className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Host</span>
              </button>
            )}
            {isAdmin && (
              <span className="flex items-center gap-1.5 rounded-full border border-amber-300/30 bg-amber-400/10 px-3 py-1.5 text-xs font-bold text-amber-200">
                <Crown className="h-3.5 w-3.5" />
                HOST
              </span>
            )}
            <button
              onClick={leave}
              title="Leave the party"
              className="flex h-8 w-8 items-center justify-center rounded-full border border-white/10 bg-white/5 text-zinc-400 transition hover:border-rose-400/40 hover:text-rose-300"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
      </header>

      {/* ---------- Body ----------
           PC / laptop (md and up): three real columns — Lyrics | Deck |
           Queue — nothing scrolls except the inside of a panel.
           Phone: one full-screen panel at a time, chosen from the bottom
           bar. The deck is never unmounted or shrunk (mobile browsers
           throttle hidden/tiny iframes and the room would fall out of
           sync); when another tab is up it simply becomes transparent and
           untouchable behind it. */}
      <div className="relative z-10 mx-auto flex min-h-0 w-full max-w-[1720px] flex-1 flex-col overflow-hidden px-2.5 pb-2 pt-2.5 sm:px-5 sm:pt-3.5 md:grid md:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)_minmax(0,0.95fr)] md:gap-4 md:pb-3 lg:grid-cols-[minmax(320px,1fr)_minmax(420px,1.15fr)_minmax(300px,400px)] xl:grid-cols-[minmax(380px,1fr)_minmax(460px,1.05fr)_420px] xl:gap-5">
        {/* DECK */}
        <section
          aria-label="Deck"
          className={`min-h-0 flex-col items-center justify-center overflow-y-auto nice-scroll ${
            tab === "deck"
              ? "flex flex-1"
              : "pointer-events-none absolute inset-0 -z-10 flex opacity-0"
          } md:pointer-events-auto md:static md:z-auto md:order-2 md:flex md:flex-1 md:opacity-100`}
        >
          <div className="w-full">
            <NowPlaying
              snap={snap}
              isAdmin={isAdmin}
              onPlayerAction={playerAction}
              onGoDiscover={goDiscover}
            />
            {isAdmin && (
              <AdminDock
                onAdmin={adminAction}
                onPlayer={playerAction}
                isFreeEntry={snap?.party.isFreeEntry ?? false}
              />
            )}
          </div>
        </section>

        {/* LYRICS — left column on wide screens */}
        <section
          aria-label="Lyrics"
          className={`${
            tab === "lyrics" ? "flex" : "hidden"
          } min-h-0 flex-1 flex-col overflow-hidden md:order-1 md:flex`}
        >
          <LyricsOverlay
            key={snap?.nowPlaying?.videoId ?? "idle"}
            title={snap?.nowPlaying?.title}
            artist={snap?.nowPlaying?.artist}
            durationSec={snap?.nowPlaying?.durationSec}
          />
        </section>

        {/* QUEUE / DISCOVER / CHAT — right column on wide screens */}
        <aside
          aria-label="Queue and room"
          className={`${
            tab === "queue" || tab === "search" || tab === "chat"
              ? "flex"
              : "hidden"
          } min-h-0 flex-1 flex-col overflow-hidden md:order-3 md:flex`}
        >
          <div className="glass-deep flex h-full min-h-0 flex-col overflow-hidden rounded-[1.4rem] sm:rounded-[1.8rem]">
            {/* tabs */}
            <div className="flex shrink-0 items-center gap-1 border-b border-white/5 p-2">
              <SideTab
                active={rightTab === "queue"}
                onClick={() => {
                  setRightTab("queue");
                  setTab("queue");
                }}
                icon={<ListMusic className="h-4 w-4" />}
                label={`Queue${queueCount ? ` · ${queueCount}` : ""}`}
              />
              <SideTab
                active={rightTab === "search"}
                onClick={() => {
                  setRightTab("search");
                  setTab("search");
                }}
                icon={<Search className="h-4 w-4" />}
                label="Discover"
              />
              <SideTab
                active={rightTab === "chat"}
                onClick={() => {
                  setRightTab("chat");
                  setTab("chat");
                  setUnreadChat(0);
                }}
                icon={<MessageSquare className="h-4 w-4" />}
                label="Chat"
                dot={unreadBadge > 0}
                dotCount={unreadBadge}
              />
            </div>
            <div className="min-h-0 flex-1 overflow-hidden">
              {rightTab === "queue" && (
                <QueuePanel
                  snap={snap}
                  me={me}
                  isAdmin={isAdmin}
                  adminKey={adminKey}
                  refresh={refresh}
                  onGoDiscover={goDiscover}
                />
              )}
              {rightTab === "search" && <SearchPanel me={me} refresh={refresh} />}
              {rightTab === "chat" && <ChatPanel me={me} chat={snap?.chat ?? []} />}
            </div>
          </div>
        </aside>
      </div>

      {/* ---------- phone panel switcher ---------- */}
      <nav className="z-40 shrink-0 border-t border-white/10 bg-[#08080f]/95 backdrop-blur-xl md:hidden">
        <div className="mx-auto grid max-w-lg grid-cols-5 gap-1 px-2 pt-1.5 pb-[max(0.4rem,env(safe-area-inset-bottom))]">
          <NavBtn
            active={tab === "deck"}
            onClick={() => setTab("deck")}
            icon={<Disc3 className="h-4.5 w-4.5" />}
            label="Deck"
            playing={!!playing}
          />
          <NavBtn
            active={tab === "lyrics"}
            onClick={() => setTab("lyrics")}
            icon={<MicVocal className="h-4.5 w-4.5" />}
            label="Lyrics"
          />
          <NavBtn
            active={tab === "queue"}
            onClick={() => {
              setTab("queue");
              setRightTab("queue");
            }}
            icon={<ListMusic className="h-4.5 w-4.5" />}
            label="Queue"
            badge={queueCount}
          />
          <NavBtn
            active={tab === "search"}
            onClick={() => {
              setTab("search");
              setRightTab("search");
            }}
            icon={<Search className="h-4.5 w-4.5" />}
            label="Find"
          />
          <NavBtn
            active={tab === "chat"}
            onClick={() => {
              setTab("chat");
              setRightTab("chat");
              setUnreadChat(0);
            }}
            icon={<MessageSquare className="h-4.5 w-4.5" />}
            label="Chat"
            badge={unreadBadge}
            accent
          />
        </div>
      </nav>

      {/* ---------- host unlock modal ---------- */}
      {hostModal && (
        <HostModal
          me={me}
          onClose={() => setHostModal(false)}
          onUnlocked={(key, upgraded) => {
            localStorage.setItem(LS_ADMIN, key);
            setAdminKey(key);
            if (upgraded) onMe(upgraded);
            setHostModal(false);
            refresh();
          }}
          roomClosed={snap ? !snap.party.isOpen : false}
        />
      )}
      {!snap?.party.isOpen && snap && isAdmin && (
        <ReopenBanner onOpen={() => adminAction("openParty")} />
      )}

      {/* ---------- reactions ---------- */}
      <FloatingReactions reactions={visibleReactions} />
      <ReactionBar onReact={sendReaction} />
    </main>
  );
}

/* =============== pieces =============== */

function SideTab({
  active,
  onClick,
  icon,
  label,
  dot,
  dotCount,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  dot?: boolean;
  dotCount?: number;
}) {
  return (
    <button
      onClick={onClick}
      className={`relative flex flex-1 items-center justify-center gap-2 rounded-xl px-3 py-2 text-xs font-semibold transition ${
        active
          ? "bg-white/10 text-white"
          : "text-zinc-500 hover:bg-white/5 hover:text-zinc-300"
      }`}
    >
      {icon}
      {label}
      {dot && (
        <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-fuchsia-500 px-1 text-[9px] font-bold text-white">
          {dotCount && dotCount > 9 ? "9+" : dotCount}
        </span>
      )}
    </button>
  );
}

function NavBtn({
  active,
  onClick,
  icon,
  label,
  badge,
  playing,
  accent,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  badge?: number;
  playing?: boolean;
  accent?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      className={`relative flex min-h-[44px] flex-col items-center justify-center gap-0.5 rounded-2xl text-[10px] font-semibold transition active:scale-95 ${
        active ? "bg-white/10 text-white" : "text-zinc-500"
      }`}
    >
      <span className={playing ? "animate-spin-slow" : ""}>{icon}</span>
      {label}
      {!!badge && (
        <span
          className={`absolute right-1.5 top-1 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[9px] font-bold text-white ${
            accent ? "bg-fuchsia-500" : "bg-zinc-600"
          }`}
        >
          {badge > 9 ? "9+" : badge}
        </span>
      )}
    </button>
  );
}

function AdminDock({
  onAdmin,
  onPlayer,
  isFreeEntry,
}: {
  onAdmin: (a: string) => void;
  onPlayer: (a: string, e?: Record<string, unknown>) => void;
  isFreeEntry: boolean;
}) {
  const [armEnd, setArmEnd] = useState(false);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => void) => {
    setBusy(true);
    await fn();
    setBusy(false);
  };
  return (
    <div className="glass-deep mx-auto mt-3 flex w-fit max-w-full flex-wrap items-center justify-center gap-1.5 rounded-2xl p-1.5">
      <span className="mr-1 hidden items-center gap-1.5 px-2 text-[10px] font-bold uppercase tracking-[0.22em] text-amber-200/80 xl:flex">
        <Crown className="h-3.5 w-3.5" /> deck
      </span>
      <DockBtn title="Skip track" onClick={() => run(() => onPlayer("skip"))}>
        <SkipForward className="h-3.5 w-3.5" />
        <span className="text-[11px] font-semibold">Skip</span>
      </DockBtn>
      <DockBtn
        title="Clear queue"
        onClick={() => run(() => onAdmin("clearQueue"))}
      >
        <ListX className="h-3.5 w-3.5" />
        <span className="hidden text-[11px] font-semibold sm:inline">
          Clear queue
        </span>
      </DockBtn>
      <DockBtn
        title="Clear chat"
        onClick={() => run(() => onAdmin("clearChat"))}
      >
        <MessageSquareOff className="h-3.5 w-3.5" />
        <span className="hidden text-[11px] font-semibold sm:inline">
          Clear chat
        </span>
      </DockBtn>
      <DockBtn
        title="Reset everything (keep room open)"
        onClick={() => run(() => onAdmin("clearAll"))}
      >
        <RotateCcw className="h-3.5 w-3.5" />
        <span className="hidden text-[11px] font-semibold sm:inline">Reset</span>
      </DockBtn>
      <DockBtn
        title={
          isFreeEntry
            ? "Free entry is ON — anyone can walk straight in, no password. Click to require the vibe code again."
            : "Free entry: open house — no party password, guests enter directly on page load"
        }
        onClick={() =>
          run(() => onAdmin(isFreeEntry ? "disableFreeEntry" : "enableFreeEntry"))
        }
      >
        <DoorOpen
          className={`h-3.5 w-3.5 ${isFreeEntry ? "text-emerald-300" : ""}`}
        />
        <span
          className={`hidden text-[11px] font-semibold sm:inline ${
            isFreeEntry ? "text-emerald-200" : ""
          }`}
        >
          {isFreeEntry ? "Free entry ON" : "Free entry"}
        </span>
      </DockBtn>
      <button
        onClick={() => {
          if (!armEnd) {
            setArmEnd(true);
            setTimeout(() => setArmEnd(false), 3200);
            return;
          }
          run(() => onAdmin("endParty"));
        }}
        className={`flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-[11px] font-bold transition ${
          armEnd
            ? "bg-red-500 text-white shadow-[0_0_24px_rgba(239,68,68,0.5)]"
            : "border border-red-400/30 bg-red-500/10 text-red-300 hover:bg-red-500/20"
        }`}
      >
        {busy ? (
          <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Power className="h-3.5 w-3.5" />
        )}
        {armEnd ? "Tap again to END" : "End party"}
      </button>
    </div>
  );
}

function DockBtn({
  children,
  onClick,
  title,
}: {
  children: React.ReactNode;
  onClick: () => void;
  title: string;
}) {
  return (
    <button
      title={title}
      onClick={onClick}
      className="flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/5 px-2.5 py-1.5 text-zinc-300 transition hover:border-violet-400/40 hover:text-white"
    >
      {children}
    </button>
  );
}

function ReopenBanner({ onOpen }: { onOpen: () => void }) {
  return (
    <div className="fixed bottom-24 left-1/2 z-40 -translate-x-1/2 md:bottom-6">
      <div className="glass-deep flex items-center gap-4 rounded-2xl px-5 py-3">
        <p className="text-sm text-zinc-300">
          Room is currently closed to guests.
        </p>
        <button
          onClick={onOpen}
          className="rounded-xl bg-gradient-to-r from-violet-500 to-fuchsia-500 px-4 py-2 text-xs font-bold uppercase tracking-widest text-white"
        >
          Reopen doors
        </button>
      </div>
    </div>
  );
}

function HostModal({
  me,
  onClose,
  onUnlocked,
  roomClosed,
}: {
  me: JoinedUser;
  onClose: () => void;
  onUnlocked: (key: string, upgraded: JoinedUser | null) => void;
  roomClosed: boolean;
}) {
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!pw.trim() || busy) return;
    setBusy(true);
    setErr("");
    try {
      const check = await fetch("/api/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "admin", password: pw.trim() }),
      });
      if (!check.ok) {
        setErr("Wrong host password.");
        setBusy(false);
        return;
      }
      const join = await fetch("/api/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "join",
          password: pw.trim(),
          adminPassword: pw.trim(),
          name: me.name,
        }),
      }).then((r) => r.json());
      if (roomClosed) {
        await fetch("/api/admin", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "openParty", adminKey: pw.trim() }),
        });
      }
      onUnlocked(pw.trim(), join?.user ?? null);
    } catch {
      setErr("Network hiccup. Try again.");
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="glass-deep w-full max-w-sm animate-pop-in rounded-3xl p-7"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-5 flex items-start justify-between">
          <div>
            <p className="flex items-center gap-2 font-display text-lg text-white">
              <Crown className="h-5 w-5 text-amber-300" /> Host access
            </p>
            <p className="mt-1 text-xs text-zinc-500">
              Control the deck, rearrange the queue, moderate the room.
            </p>
          </div>
          <button
            onClick={onClose}
            className="rounded-full p-1.5 text-zinc-500 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <input
          type="password"
          autoFocus
          value={pw}
          onChange={(e) => setPw(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && submit()}
          placeholder="host password"
          className="w-full rounded-2xl border border-white/10 bg-black/40 px-5 py-3.5 text-center font-display tracking-[0.3em] text-white outline-none focus:border-amber-300/50"
        />
        {err && <p className="mt-3 text-center text-sm text-rose-300">{err}</p>}
        <button
          onClick={submit}
          disabled={busy || !pw.trim()}
          className="mt-5 flex w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-amber-400 to-orange-500 px-5 py-3.5 font-display text-sm font-bold uppercase tracking-[0.2em] text-black transition hover:shadow-[0_0_30px_rgba(251,191,36,0.35)] disabled:opacity-40"
        >
          {busy ? (
            <LoaderCircle className="h-5 w-5 animate-spin" />
          ) : (
            "Take the deck"
          )}
        </button>
      </div>
    </div>
  );
}
