import { errorText } from "~/lib/errorText.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  Bot,
  FileText,
  Image as ImageIcon,
  Loader2,
  Mic,
  MicOff,
  Paperclip,
  RefreshCw,
  Send,
  Smartphone,
  SquareTerminal,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { ProjectRow } from "~/ipc/commands.ts";
import {
  PTY_RELOADED_EVENT,
  type RuntimeMode,
  sessionStart,
} from "~/ipc/session.ts";
import {
  HOME_SCOPE_ID,
  isPrimaryWorktreeId,
  PRIMARY_WORKTREE_ID,
  type WorktreeRow,
  worktreeList,
} from "~/ipc/worktree.ts";
import { fsAbsPath, fsOpenExternal } from "~/ipc/fs.ts";
import {
  claudePtySpawn,
  claudePureRefreshTitle,
  onPureState,
  onTakeover,
  terminalKill,
  terminalList,
  terminalWrite,
} from "~/ipc/terminal.ts";
import { mobileTakeoverForceRelease } from "~/ipc/mobile.ts";
import { attachmentSave, blobToBase64 } from "~/ipc/attachments.ts";
import {
  playEscalationChime,
  playMissionDoneChime,
} from "~/lib/notificationSound.ts";
import { claudeLanguageDirective } from "~/lib/claudeLanguage.ts";
import { useBusyStore } from "~/stores/busyStore.ts";
import {
  type SpeechRecognitionHook,
  stripVoiceSubmitCommand,
  toSpeechLocale,
  useSpeechRecognition,
} from "~/hooks/useSpeechRecognition.ts";
import { useSessionStore } from "~/stores/sessionStore.ts";
import { useKeybindingsStore } from "~/stores/keybindingsStore.ts";
import { matchesKey } from "~/lib/keybindings.ts";
import { useFileDrop } from "~/hooks/useFileDrop.ts";
import { useAppSettingsStore } from "~/stores/appSettingsStore.ts";
import {
  requestTerminalRedraw,
  TerminalView,
} from "~/components/TerminalPanel.tsx";
import { FileViewerModal } from "~/components/FileViewerModal.tsx";
import { MobileTakeoverModal } from "~/components/MobileTakeoverModal.tsx";
import { AutopilotPanel } from "~/components/AutopilotPanel.tsx";
import { BranchChip } from "~/components/BranchChip.tsx";
import { useAutopilotStore } from "~/stores/autopilotStore.ts";
import { useAutopilotAlertStore } from "~/stores/autopilotAlertStore.ts";
import { onAutopilotEvent } from "~/ipc/autopilot.ts";

/**
 * Turn a path token clicked in the terminal into a worktree-relative path the
 * fs IPC accepts (it rejects absolute paths and `..`). `cwd` is the PTY's
 * working directory, which equals the worktree root for pure sessions. Returns
 * null when the path escapes the worktree (can't be opened via worktree-scoped
 * fs ops) or can't be resolved. A `~/…` path — or an absolute one under
 * `homeDir` (the environment's home, once known) — is returned home-relative
 * with `home: true`: the caller opens it in the backend's home scope.
 */
function resolveRelPath(
  raw: string,
  cwd: string,
  homeDir: string | null,
  wslDistro: string | null,
): { rel: string; home: boolean } | null {
  // Drop a trailing :line[:col] locator, then normalize separators.
  let p = raw.replace(/:\d+(?::\d+)?$/, "").replace(/\\/g, "/");
  if (p.startsWith("~/")) {
    const rel = p.slice(2).replace(/^\/+/, "");
    const escapes = rel.split("/").some((seg) => seg === "..");
    return rel && !escapes ? { rel, home: true } : null;
  }
  let base = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  // A WSL UNC cwd (\\wsl.localhost\<distro>\home\…) maps to the POSIX path the
  // distro — and claude's output — actually use.
  const UNC_RE = /^\/\/(?:wsl\.localhost|wsl\$)\/([^/]+)(.*)$/i;
  const unc = base.match(UNC_RE);
  if (unc) base = unc[2] || "/";
  // The same UNC form in the clicked path itself (claude prints it when
  // pointing a Windows user at a file inside the distro). Only this project's
  // own distro is reachable — anything else stays unopenable.
  const pUnc = p.match(UNC_RE);
  if (pUnc) {
    const distro = wslDistro ?? unc?.[1];
    if (distro?.toLowerCase() !== pUnc[1]?.toLowerCase()) return null;
    p = pUnc[2] || "/";
  }

  const isAbs = /^[A-Za-z]:\//.test(p) || p.startsWith("/");
  if (isAbs) {
    // Path below `root` (case-insensitive: Windows paths), or null.
    const below = (root: string): string | null => {
      const r = root.replace(/\\/g, "/").replace(/\/+$/, "");
      if (!r) return null;
      const rel = p.toLowerCase().startsWith(`${r.toLowerCase()}/`)
        ? p.slice(r.length + 1)
        : null;
      if (!rel || rel.split("/").some((seg) => seg === "..")) return null;
      return rel;
    };
    const inWorktree = below(base);
    if (inWorktree) return { rel: inWorktree, home: false };
    const inHome = homeDir ? below(homeDir) : null;
    return inHome ? { rel: inHome, home: true } : null;
  }
  // Relative → already worktree-root-relative (cwd == root). Reject escapes.
  p = p.replace(/^\.\//, "");
  if (p === ".." || p.startsWith("../")) return null;
  return p ? { rel: p, home: false } : null;
}

interface Attachment {
  id: string;
  /** Path as claude should see it (POSIX inside WSL). */
  path: string;
  isImage: boolean;
}

interface Props {
  project: ProjectRow | null;
  /**
   * When set, render this session directly (skipping the start picker) — used
   * to embed a pure session as a Multi View pane. When absent, the panel
   * follows the global active session.
   */
  sessionId?: string;
  /** Reports the pane's claude PTY id once spawned (for broadcast). */
  onPtyReady?: (ptyId: string) => void;
  /** Hide the panel's own header (the embedding pane provides its own). */
  embedded?: boolean;
  /** Toggle the session's shell terminal dock (non-embedded only). */
  onToggleTerminal?: (() => void) | undefined;
  /** Whether the shell terminal dock is currently open. */
  terminalOpen?: boolean;
}

/**
 * "Claude Code puro" — the interactive `claude` TUI hosted in a PTY, replacing
 * the structured chat surface when pure mode is enabled. The xterm is the
 * primary interface (type straight into it); the composer bar below is a
 * convenience for voice dictation and attachments, both of which inject text
 * into the same PTY stdin.
 */
export function PureClaudePanel({
  project,
  sessionId,
  onPtyReady,
  embedded,
  onToggleTerminal,
  terminalOpen,
}: Props) {
  const { t, i18n } = useTranslation("chat");
  const activeId = useSessionStore((s) => s.activeSessionId);
  const setActive = useSessionStore((s) => s.setActive);

  if (!project) {
    return (
      <div className="flex h-full items-center justify-center text-[12px] text-neutral-500">
        {t("pure_no_project")}
      </div>
    );
  }

  // Embedded (Multi View pane): a fixed session, no start picker, no header.
  if (sessionId) {
    return (
      <PureSessionView
        key={sessionId}
        sessionId={sessionId}
        project={project}
        i18nLang={i18n.language}
        onPtyReady={onPtyReady}
        embedded={embedded}
      />
    );
  }

  return activeId ? (
    <PureSessionView
      key={activeId}
      sessionId={activeId}
      project={project}
      i18nLang={i18n.language}
      onToggleTerminal={onToggleTerminal}
      terminalOpen={terminalOpen}
    />
  ) : (
    <PureStartView project={project} onStarted={setActive} />
  );
}

// ── Start view: pick worktree/model/runtime, then create a pure session ──────

function PureStartView({
  project,
  onStarted,
}: {
  project: ProjectRow;
  onStarted: (id: string) => void;
}) {
  const { t } = useTranslation("chat");
  const [worktrees, setWorktrees] = useState<WorktreeRow[]>([]);
  const [worktreeId, setWorktreeId] = useState<string>("");
  const [model, setModel] = useState<string>("");
  const [runtime, setRuntime] = useState<RuntimeMode>(
    () => useAppSettingsStore.getState().defaultRuntime,
  );
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void worktreeList({ project_id: project.id })
      .then((rows) => {
        if (!cancelled) setWorktrees(rows);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [project.id]);

  const start = useCallback(async () => {
    setStarting(true);
    setError(null);
    try {
      const wt = worktreeId
        ? worktrees.find((w) => w.id === worktreeId) ?? null
        : null;
      const wtIdToSend =
        wt && !isPrimaryWorktreeId(wt.id) ? wt.id : undefined;
      const res = await sessionStart({
        project_id: project.id,
        provider_id: "claude",
        environment: project.environment,
        cwd: wt ? wt.path : project.root_path,
        model,
        runtime,
        env_mode: "default",
        kind: "pure",
        ...(wtIdToSend ? { worktree_id: wtIdToSend } : {}),
      });
      onStarted(res.session_id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setStarting(false);
    }
  }, [project, worktrees, worktreeId, model, runtime, onStarted]);

  return (
    <div className="flex h-full items-center justify-center p-6">
      <div className="w-full max-w-md rounded-xl border border-neutral-800 bg-neutral-900/50 p-5">
        <h2 className="mb-1 flex items-center gap-2 text-sm font-medium text-neutral-100">
          <TerminalIcon className="size-4" strokeWidth={1.75} />
          {t("pure_start_title")}
        </h2>
        <p className="mb-4 text-[11px] text-neutral-500">
          {t("pure_start_desc")}
        </p>

        <label className="mb-3 block">
          <span className="mb-1 block text-[11px] text-neutral-400">
            {t("pure_workspace_label")}
          </span>
          <select
            value={worktreeId}
            onChange={(e) => setWorktreeId(e.target.value)}
            className="w-full rounded border border-neutral-800 bg-neutral-950 px-2 py-1.5 text-[12px] text-neutral-200 outline-none focus:border-neutral-700"
          >
            <option value="" className="bg-neutral-900">
              {t("pure_workspace_root")}
            </option>
            {worktrees
              .filter((w) => !w.is_primary && !w.removed_at)
              .map((w) => (
                <option key={w.id} value={w.id} className="bg-neutral-900">
                  {w.name} ({w.branch})
                </option>
              ))}
          </select>
        </label>

        <label className="mb-3 block">
          <span className="mb-1 block text-[11px] text-neutral-400">
            {t("pure_model_label")}
          </span>
          <input
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder={t("pure_model_placeholder")}
            className="w-full rounded border border-neutral-800 bg-neutral-950 px-2 py-1.5 text-[12px] text-neutral-200 outline-none focus:border-neutral-700"
          />
        </label>

        <label className="mb-4 block">
          <span className="mb-1 block text-[11px] text-neutral-400">
            {t("pure_runtime_label")}
          </span>
          <select
            value={runtime}
            onChange={(e) => setRuntime(e.target.value as RuntimeMode)}
            className="w-full rounded border border-neutral-800 bg-neutral-950 px-2 py-1.5 text-[12px] text-neutral-200 outline-none focus:border-neutral-700"
          >
            <option value="supervised" className="bg-neutral-900">
              {t("pure_runtime_supervised")}
            </option>
            <option value="accept_edits" className="bg-neutral-900">
              {t("pure_runtime_accept_edits")}
            </option>
            <option value="full_access" className="bg-neutral-900">
              {t("pure_runtime_full_access")}
            </option>
            <option value="plan" className="bg-neutral-900">
              {t("pure_runtime_plan")}
            </option>
          </select>
        </label>

        {error && (
          <p className="mb-3 rounded border border-red-900/60 bg-red-950/30 px-2 py-1 text-[11px] text-red-200">
            {error}
          </p>
        )}

        <button
          type="button"
          onClick={() => void start()}
          disabled={starting}
          className="w-full rounded bg-neutral-200 px-3 py-1.5 text-[12px] font-medium text-neutral-900 hover:bg-white disabled:opacity-50"
        >
          {starting ? t("pure_starting") : t("pure_start_button")}
        </button>
      </div>
    </div>
  );
}

// ── Session view: claude PTY + composer bar ──────────────────────────────────

function PureSessionView({
  sessionId,
  project,
  i18nLang,
  onPtyReady,
  embedded,
  onToggleTerminal,
  terminalOpen,
}: {
  sessionId: string;
  project: ProjectRow;
  i18nLang: string;
  onPtyReady?: ((ptyId: string) => void) | undefined;
  embedded?: boolean | undefined;
  onToggleTerminal?: (() => void) | undefined;
  terminalOpen?: boolean | undefined;
}) {
  const { t } = useTranslation("chat");
  const [termId, setTermId] = useState<string | null>(null);
  const [cwd, setCwd] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Backend sniffer flagged an "API Error" line in this turn's output — show a
  // warning banner until the user's next submit clears it (reset on `\r`).
  const [apiError, setApiError] = useState(false);
  const [text, setText] = useState("");
  // True while a phone has taken over this session's PTY — the desktop view
  // freezes (overlay + disabled composer) until the phone releases or the user
  // forces control back. Driven by the backend `session:<id>:takeover` event.
  const [takenOver, setTakenOver] = useState(false);
  // Ctrl/Cmd+click target when opening a terminal file path in the in-app modal.
  const [openTarget, setOpenTarget] = useState<{
    worktreeId: string;
    relPath: string;
  } | null>(null);
  const openFilesExternally = useAppSettingsStore((s) => s.openFilesExternally);
  // The fs ops a file-open uses must be scoped to the SESSION's own project +
  // worktree, not whatever project is selected in the sidebar (`project`). A
  // pure session can run against a different project than the active one — using
  // `project.id` joined the session's relative path onto the wrong root (the
  // "Windows cannot find …" error). Fall back to the prop only if the snapshot
  // hasn't hydrated yet.
  const setBusy = useBusyStore((s) => s.setBusy);
  const setNeedsInput = useSessionStore((s) => s.setNeedsInput);
  const openProjectId = useSessionStore(
    (s) => s.snapshots[sessionId]?.project_id ?? project.id,
  );
  const worktreeId = useSessionStore(
    (s) => s.snapshots[sessionId]?.worktree_id ?? PRIMARY_WORKTREE_ID,
  );
  // Attachments shown as chips ([Image #N] / [File #N]); the raw `@path` is
  // only assembled at send time, never shown in the textarea.
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const ensuredRef = useRef<string | null>(null);

  // Mobile takeover pairing dialog (QR + on/off). Server is global; this is the
  // on-ramp. Non-embedded header only.
  const [mobileOpen, setMobileOpen] = useState(false);

  // Auto-pilot: floating mission panel + engaged indicator on the header button.
  const [autopilotOpen, setAutopilotOpen] = useState(false);
  // Auto-opening "thinking" tooltip on the auto-pilot button.
  const [pilotTipVisible, setPilotTipVisible] = useState(false);
  const autopilotHydrate = useAutopilotStore((s) => s.hydrate);
  const autopilotOn = useAutopilotStore((s) => s.enabled[sessionId] ?? false);
  const autopilotThinking = useAutopilotStore((s) => !!s.thinking[sessionId]);
  const autopilotReasoning = useAutopilotStore(
    (s) => s.reasoning[sessionId] ?? "",
  );
  const autopilotPushLog = useAutopilotStore((s) => s.pushLog);
  const autopilotSetEnabled = useAutopilotStore((s) => s.setEnabled);
  const autopilotSetThinking = useAutopilotStore((s) => s.setThinking);
  const autopilotSetReasoning = useAutopilotStore((s) => s.setReasoning);
  const autopilotSetDone = useAutopilotStore((s) => s.setDone);
  useEffect(() => {
    autopilotHydrate(sessionId);
  }, [sessionId, autopilotHydrate]);

  // Stream the backend pilot's decisions into the store log. Lives here (not the
  // panel) so the log accumulates and a Halt auto-disengages even with the panel
  // closed. The backend already stopped driving on Halt; we just sync UI state.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void onAutopilotEvent(sessionId, (event) => {
      // "thinking" is transient feedback, not a decision — flip the flag, don't
      // clutter the log. Any other event means the step resolved → clear it.
      if (event.kind === "thinking") {
        autopilotSetThinking(sessionId, true);
        return;
      }
      // "reasoning" carries the Supervisor's rationale — surface it for the
      // tooltip and keep the thinking flag on (the action event follows right
      // after). Not a decision, so it stays out of the mini-log.
      if (event.kind === "reasoning") {
        autopilotSetReasoning(sessionId, event.text);
        return;
      }
      autopilotSetThinking(sessionId, false);
      autopilotPushLog(sessionId, event);
      if (
        event.kind === "halted" ||
        event.kind === "error" ||
        event.kind === "escalated" ||
        event.kind === "done"
      ) {
        autopilotSetEnabled(sessionId, false);
      }
      // Escalation = "I can't do this, you have to" — alert hard: a distinct
      // chime (regardless of focus) + a balloon carrying the explanation.
      if (event.kind === "escalated") {
        playEscalationChime();
        useAutopilotAlertStore.getState().raise(sessionId, event.why);
      }
      // Mission complete — the pilot shut itself off. Mark the thread done
      // (purple dot) and play the "work complete" chime.
      if (event.kind === "done") {
        autopilotSetDone(sessionId, true);
        playMissionDoneChime();
      }
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [sessionId, autopilotPushLog, autopilotSetEnabled, autopilotSetThinking]);

  // Drive the auto-pilot "thinking" tooltip: visible while a step is in flight,
  // and lingering a few seconds after the last rationale lands so it is readable.
  useEffect(() => {
    if (autopilotThinking) {
      setPilotTipVisible(true);
      return;
    }
    if (!autopilotReasoning) {
      setPilotTipVisible(false);
      return;
    }
    setPilotTipVisible(true);
    const id = window.setTimeout(() => setPilotTipVisible(false), 8000);
    return () => window.clearTimeout(id);
  }, [autopilotThinking, autopilotReasoning]);

  // Auto-recover a dead claude PTY. The interactive `claude` TUI exits on a
  // double Ctrl+C (and on any crash); without this the pane just freezes on
  // "[process exited]" and the user has to leave and re-enter the session. On
  // exit we respawn — and because `claude_pty_spawn` resumes from the existing
  // `<session-id>.jsonl` transcript, the conversation continues where it died.
  //
  // Crash-loop guard: if claude keeps dying within RESPAWN_MIN_MS of being
  // (re)spawned, count strikes; after RESPAWN_MAX consecutive fast deaths stop
  // respawning and surface an error instead of thrashing forever. A death after
  // a healthy run (≥ RESPAWN_MIN_MS uptime) resets the strike counter.
  const RESPAWN_MIN_MS = 4000;
  const RESPAWN_MAX = 3;
  const [spawnNonce, setSpawnNonce] = useState(0);
  const spawnAtRef = useRef(0);
  const respawnStrikesRef = useRef(0);
  const termIdRef = useRef<string | null>(null);
  useEffect(() => {
    termIdRef.current = termId;
  }, [termId]);

  const onPtyExit = useCallback(() => {
    const uptime = Date.now() - spawnAtRef.current;
    respawnStrikesRef.current =
      uptime < RESPAWN_MIN_MS ? respawnStrikesRef.current + 1 : 0;
    if (respawnStrikesRef.current > RESPAWN_MAX) {
      setError(t("pure_respawn_failed"));
      return;
    }
    // Purge the dead PTY from the backend registry — it lingers there after a
    // child exit (only `kill` removes it), so a plain remount would re-attach
    // to the corpse via `terminalList` instead of spawning fresh.
    const dead = termIdRef.current;
    if (dead) void terminalKill({ id: dead }).catch(() => {});
    // Cleared now (not on the next render) so a reload signal for the same
    // dead id can't trigger a second respawn on top of this one.
    termIdRef.current = null;
    ensuredRef.current = null;
    setTermId(null);
    setSpawnNonce((n) => n + 1);
  }, [t]);

  // Session reload (sidebar → "Reload Claude"): the backend killed our claude
  // PTY on purpose. Respawn right away — the spawn resumes the transcript —
  // without counting a crash strike. Matching on the killed id keeps this from
  // double-firing when the PTY's own exit event already triggered a respawn.
  useEffect(() => {
    const onReloaded = (e: Event) => {
      const killed = (e as CustomEvent<string[]>).detail;
      const current = termIdRef.current;
      if (!current || !killed.includes(current)) return;
      respawnStrikesRef.current = 0;
      termIdRef.current = null;
      ensuredRef.current = null;
      setError(null);
      setTermId(null);
      setSpawnNonce((n) => n + 1);
    };
    window.addEventListener(PTY_RELOADED_EVENT, onReloaded);
    return () => window.removeEventListener(PTY_RELOADED_EVENT, onReloaded);
  }, []);

  const taRef = useRef<HTMLTextAreaElement | null>(null);

  // Pure sessions get no auto-title from a turn-event stream. Instead we read
  // claude's own transcript (it's written under our `--session-id`) once a turn
  // settles. The backend no-ops if the session is already titled, so calling it
  // again is cheap and idempotent; stop once it sticks.
  const titleSetRef = useRef(false);
  const refreshTitle = useCallback(() => {
    if (titleSetRef.current) return;
    void claudePureRefreshTitle({ session_id: sessionId })
      .then((title) => {
        if (title) titleSetRef.current = true;
      })
      .catch(() => {});
  }, [sessionId]);

  // Dot state (busy / needs-input) and the chimes are owned by the single
  // pure-state bridge in `Sidebar` — this panel only watches the same backend
  // snapshot to auto-title on a turn settling (busy → done). Tracking the
  // transition avoids titling on a freshly-resumed idle session.
  const prevBusyRef = useRef(false);
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void onPureState(sessionId, (snap) => {
      const wasBusy = prevBusyRef.current;
      prevBusyRef.current = snap.busy;
      if (wasBusy && !snap.busy) refreshTitle();
      setApiError(snap.errored);
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [sessionId, refreshTitle]);

  // One attempt shortly after mount catches resumed sessions whose transcript
  // already exists from a previous run.
  useEffect(() => {
    const id = window.setTimeout(refreshTitle, 3000);
    return () => window.clearTimeout(id);
  }, [refreshTitle]);

  // Mobile takeover: freeze this view while a phone drives the PTY.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void onTakeover(sessionId, (snap) => setTakenOver(snap.active)).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
      // Leaving the view drops the listener; clear the local flag so a remount
      // starts un-frozen and re-syncs from the next event.
      setTakenOver(false);
    };
  }, [sessionId]);

  const forceRelease = useCallback(() => {
    void mobileTakeoverForceRelease({ session_id: sessionId }).catch(() => {});
  }, [sessionId]);

  const onPtyInput = useCallback((data: string) => {
    // A submit (Enter, unless Shift held for a newline) starts a turn. The
    // backend resets its latches + stamps its output clock on the `\r` and will
    // emit a fresh busy snapshot once claude paints its spinner; reflect the
    // turn start here immediately so the dot doesn't lag. Other keystrokes don't.
    if (data.includes("\r")) {
      setBusy(sessionId, true);
      setNeedsInput(sessionId, false);
      // A resubmit clears the API-error warning (the backend resets its latch on
      // the same `\r`); drop the banner now so it doesn't linger a heartbeat.
      setApiError(false);
    }
  }, [sessionId, setBusy, setNeedsInput]);

  // NB: no unmount-clear here. Leaving the chat tab unmounts this panel mid-turn
  // and clearing on unmount made the sidebar dot vanish while still working. The
  // idle clear lives at the App level instead (watches the PTY output and
  // survives tab switches); see App.tsx.

  // Ensure exactly one claude PTY exists for this session: reuse an existing
  // one (survives remounts) or spawn a fresh one. Deduped via `ensuredRef`
  // rather than a cancel flag — under StrictMode the effect runs twice, and a
  // cancel flag would abort the only run that spawns. Setting state after a
  // real unmount is a harmless no-op in React 18.
  useEffect(() => {
    if (ensuredRef.current === sessionId) return;
    ensuredRef.current = sessionId;
    // Capture the session this run targets. If `sessionId` changes while the
    // async work is in flight, `ensuredRef.current` moves to the new id and the
    // checks below abort, so a stale spawn can't mount the previous session's
    // PTY id into the new view. (Distinct from a cancel flag, which would also
    // abort the StrictMode re-run that actually spawns — guarding on the ref
    // keeps same-session re-runs alive.)
    const target = sessionId;
    void (async () => {
      try {
        // Only ever reuse THIS session's claude PTY — never a shell. The dock
        // spawns `kind: "shell"` PTYs against the same session id, and
        // `terminalList` returns every kind in arbitrary (HashMap) order, so
        // grabbing `existing[0]` blindly could mount a plain terminal here
        // instead of the claude TUI.
        const existing = await terminalList({ session_id: sessionId });
        if (ensuredRef.current !== target) return;
        const claudePty = existing.find((tinfo) => tinfo.kind === "claude");
        if (claudePty) {
          spawnAtRef.current = Date.now();
          setTermId(claudePty.id);
          setCwd(claudePty.cwd);
          return;
        }
        const info = await claudePtySpawn({
          session_id: sessionId,
          cols: 80,
          rows: 24,
          system_prompt: claudeLanguageDirective(
            useAppSettingsStore.getState().claudeLanguage,
          ),
        });
        if (ensuredRef.current !== target) return;
        spawnAtRef.current = Date.now();
        setTermId(info.id);
        setCwd(info.cwd);
      } catch (e) {
        if (ensuredRef.current !== target) return;
        setError(errorText(e));
        // Allow a retry on the next mount/session change.
        ensuredRef.current = null;
      }
    })();
  }, [sessionId, spawnNonce]);

  // Surface the PTY id upward (Multi View broadcast targets it).
  useEffect(() => {
    if (termId) onPtyReady?.(termId);
  }, [termId, onPtyReady]);

  const sendToPty = useCallback(
    (value: string) => {
      if (!termId) return;
      const id = termId;
      // Send the text, then the Enter as a SEPARATE write after a short pause.
      // claude's TUI has paste-burst detection: text + "\r" in one write is
      // read as a paste, so the trailing carriage return becomes a literal
      // newline instead of submitting — the intermittent "didn't submit" bug.
      // A standalone "\r" arriving after the burst window submits reliably.
      void terminalWrite({ id, data: value })
        .then(() => new Promise((r) => setTimeout(r, 60)))
        .then(() => terminalWrite({ id, data: "\r" }))
        .catch(() => {});
    },
    [termId],
  );

  // The environment's home dir, so absolute paths outside the worktree but
  // under home (scratchpads, `~` expanded by claude) open in the home scope.
  const [homeDir, setHomeDir] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setHomeDir(null);
    fsAbsPath({ projectId: openProjectId, worktreeId: HOME_SCOPE_ID, relPath: "" })
      .then((h) => alive && setHomeDir(h))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [openProjectId]);

  // Ctrl/Cmd+click on a file path in the TUI. Resolve it against the PTY cwd,
  // then either hand off to the external editor or pop the in-app modal.
  const onOpenPath = useCallback(
    (raw: string) => {
      if (!cwd) return;
      const env = project?.environment;
      const resolved = resolveRelPath(
        raw,
        cwd,
        homeDir,
        env?.kind === "wsl" ? env.distro : null,
      );
      if (!resolved) return;
      const target = {
        worktreeId: resolved.home ? HOME_SCOPE_ID : worktreeId,
        relPath: resolved.rel,
      };
      if (openFilesExternally) {
        void fsOpenExternal({ projectId: openProjectId, ...target }).catch(
          (e) => setError(errorText(e)),
        );
      } else {
        setOpenTarget(target);
      }
    },
    [cwd, homeDir, openFilesExternally, openProjectId, project, worktreeId],
  );

  // Ctrl/Cmd+click on the mic dictates then auto-submits to the PTY once
  // recognition ends. Armed via ref so it survives until `onend`. The same path
  // fires when the spoken "câmbio" command is detected mid-dictation.
  const autoSubmitOnEndRef = useRef(false);
  const [autoSubmitArmed, setAutoSubmitArmed] = useState(false);
  const prevListeningRef = useRef(false);
  // Lets the `onFinal` closure stop recognition without depending on `speech`
  // before it is initialized.
  const speechRef = useRef<SpeechRecognitionHook | null>(null);

  const speech = useSpeechRecognition({
    lang: toSpeechLocale(i18nLang),
    onFinal: (chunk) => {
      const { text: cleaned, submit: spokenSubmit } = stripVoiceSubmitCommand(chunk);
      setText((prev) => {
        const piece = cleaned.trim();
        if (!piece) return prev;
        return prev ? `${prev} ${piece}` : piece;
      });
      if (spokenSubmit) {
        autoSubmitOnEndRef.current = true;
        setAutoSubmitArmed(true);
        speechRef.current?.stop();
      }
    },
  });
  speechRef.current = speech;

  const onMicClick = (e: React.MouseEvent) => {
    if (speech.listening) {
      speech.stop();
      return;
    }
    const auto = e.ctrlKey || e.metaKey;
    autoSubmitOnEndRef.current = auto;
    setAutoSubmitArmed(auto);
    speech.start();
  };

  const addAttachment = useCallback((path: string, isImage: boolean) => {
    setAttachments((prev) => [
      ...prev,
      { id: crypto.randomUUID?.() ?? `${Date.now()}-${prev.length}`, path, isImage },
    ]);
  }, []);

  const removeAttachment = (id: string) =>
    setAttachments((prev) => prev.filter((a) => a.id !== id));

  const submit = useCallback(() => {
    if (takenOver) return; // a phone owns the PTY; backend would reject anyway
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) return;
    // Assemble the real claude input: each `@path` followed by a space, which
    // accepts claude's file autocomplete and closes the popup, THEN the text,
    // THEN a single Enter to submit. Sending `@path\r` alone only picks the
    // autocomplete entry without submitting — the bug the chips UX fixes.
    const refs = attachments.map((a) => `@${a.path} `).join("");
    // The trailing `\r` sendToPty emits drives the backend's latch reset;
    // reflect the turn start in the UI immediately. The backend owns detection.
    setBusy(sessionId, true); // sidebar pulse on
    setApiError(false); // resubmitting clears any prior API-error warning
    sendToPty(`${refs}${trimmed}`);
    setText("");
    setAttachments([]);
  }, [text, attachments, sessionId, sendToPty, setBusy, takenOver]);
  // Latest `submit` reachable from effects without making them a dep (which
  // would re-run / re-subscribe on every keystroke as text/attachments change).
  const submitRef = useRef(submit);
  submitRef.current = submit;

  // Auto-grow the composer with its content, capped (max-h-32 = 128px), and
  // collapse back to one row when cleared (submit / empty). Measures the
  // displayed value, which includes any interim dictation transcript.
  const composerValue = text + (speech.interim ? ` ${speech.interim}` : "");
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
  }, [composerValue]);

  // Auto-submit when a Ctrl+click-armed dictation ends (listening true→false).
  // Deps are just `speech.listening` — `submit` is read via its ref so this
  // doesn't re-run on every keystroke.
  useEffect(() => {
    const wasListening = prevListeningRef.current;
    prevListeningRef.current = speech.listening;
    if (wasListening && !speech.listening && autoSubmitOnEndRef.current) {
      autoSubmitOnEndRef.current = false;
      setAutoSubmitArmed(false);
      submitRef.current();
    }
  }, [speech.listening]);

  // Toggle dictation from anywhere (default Ctrl+Shift+M). Say "câmbio" to send.
  const dictateBinding = useKeybindingsStore((s) => s.bindings.toggle_dictation);
  useEffect(() => {
    if (!speech.supported) return;
    const onKey = (e: KeyboardEvent) => {
      if (matchesKey(e, dictateBinding)) {
        e.preventDefault();
        speech.toggle();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [speech.supported, speech.toggle, dictateBinding]);

  // For WSL projects a picked file comes back as a `\\wsl.localhost\<distro>\…`
  // UNC path — claude runs inside the distro and needs the POSIX form.
  const toClaudeRef = (picked: string): string => {
    const m = picked.match(/^[\\/][\\/](?:wsl\.localhost|wsl\$)[\\/][^\\/]+(.*)$/);
    if (m) return (m[1] ?? "").replace(/\\/g, "/") || "/";
    // A Windows-drive file picked for a WSL project: the distro sees the drive
    // under /mnt/<letter>.
    const drive = picked.match(/^([A-Za-z]):[\\/](.*)$/);
    if (drive && project.environment.kind === "wsl") {
      return `/mnt/${drive[1]?.toLowerCase()}/${(drive[2] ?? "").replace(/\\/g, "/")}`;
    }
    return picked;
  };

  const pickAttachment = useCallback(async () => {
    try {
      const picked = await openDialog({
        multiple: true,
        defaultPath: project.root_path,
      });
      if (!picked) return;
      for (const path of Array.isArray(picked) ? picked : [picked]) {
        const isImage = /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(path);
        addAttachment(toClaudeRef(path), isImage);
      }
    } catch (e) {
      setError(errorText(e));
    }
  }, [project.root_path, project.environment, addAttachment]);

  // Image pasted (Ctrl/Cmd+V) directly into the xterm. Save the blob, then
  // inject the saved file's path into claude's live prompt wrapped in bracketed
  // paste markers (\e[200~ … \e[201~). claude runs its path→image detection
  // only on *pasted* text, never on typed text: a bare write landed the path as
  // literal characters (no conversion), whereas a bracketed paste makes claude
  // ingest the file and render it as `[Image #N]` — matching a native-terminal
  // paste. The trailing space sits OUTSIDE the markers so it's a normal keypress
  // separating the chip from whatever the user types next. No leading `@`: that
  // opened claude's file-autocomplete popup without consuming the path, leaving
  // a stale popup that hijacked the next `@` the user typed.
  const onTerminalImagePaste = useCallback(
    async (file: File) => {
      try {
        const base64 = await blobToBase64(file);
        const info = await attachmentSave({
          bucket_id: sessionId,
          mime: file.type,
          data_base64: base64,
          ...(file.name ? { filename: file.name } : {}),
        });
        if (termId) {
          void terminalWrite({
            id: termId,
            data: `\x1b[200~${info.path}\x1b[201~ `,
          }).catch(() => {});
        }
      } catch (err) {
        setError(errorText(err));
      }
    },
    [sessionId, termId],
  );

  // Shared by paste and drop: the webview only hands over bytes (never the
  // source path), so each file is copied into the session's attachment bucket —
  // inside the distro for WSL projects — and the chip references that copy.
  const addFiles = useCallback(
    async (files: File[]) => {
      for (const file of files) {
        try {
          const base64 = await blobToBase64(file);
          const info = await attachmentSave({
            bucket_id: sessionId,
            mime: file.type,
            data_base64: base64,
            ...(file.name ? { filename: file.name } : {}),
          });
          addAttachment(info.path, (file.type || "").startsWith("image/"));
        } catch (err) {
          setError(errorText(err));
        }
      }
    },
    [sessionId, addAttachment],
  );

  const onDropFiles = useCallback(
    (files: File[]) => void addFiles(files),
    [addFiles],
  );
  const { dragging, dropProps } = useFileDrop(onDropFiles, {
    disabled: takenOver,
  });

  const onPaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData.items;
    if (!items) return;
    const files: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item && item.kind === "file") {
        const file = item.getAsFile();
        if (!file) continue;
        e.preventDefault();
        files.push(file);
      }
    }
    if (files.length > 0) await addFiles(files);
  };

  return (
    <section
      className="relative flex h-full min-h-0 flex-col bg-neutral-950"
      {...dropProps}
    >
      {!embedded && (
        <header className="flex items-center gap-2 border-b border-neutral-800 bg-neutral-900 px-3 py-1.5 text-[11px] text-neutral-300">
          <TerminalIcon className="size-3.5" strokeWidth={1.75} />
          <span className="font-medium">{t("pure_header")}</span>
          <span className="truncate text-neutral-500">· {project.name}</span>
          <BranchChip projectId={openProjectId} worktreeId={worktreeId} />
          <div className="ml-auto flex items-center gap-1">
            <button
              type="button"
              onClick={() => termId && requestTerminalRedraw(termId)}
              disabled={!termId}
              aria-label={t("pure_redraw")}
              title={t("pure_redraw")}
              className="flex size-6 items-center justify-center rounded text-neutral-500 transition hover:bg-neutral-800 hover:text-neutral-200 disabled:opacity-40"
            >
              <RefreshCw className="size-3.5" strokeWidth={1.75} />
            </button>
            <div className="relative">
              <button
                type="button"
                onClick={() => setAutopilotOpen((v) => !v)}
                aria-label={t("autopilot_open")}
                title={autopilotOn ? t("autopilot_on") : t("autopilot_off")}
                className={`flex size-6 items-center justify-center rounded transition ${
                  autopilotOpen
                    ? "bg-neutral-800 text-neutral-100"
                    : autopilotOn
                      ? "text-emerald-400 hover:bg-neutral-800"
                      : "text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200"
                }`}
              >
                <Bot className="size-3.5" strokeWidth={1.75} />
              </button>
              {/* Thinking tooltip — auto-opens while the pilot consults the
                  Supervisor and shows its latest rationale. Hidden when the full
                  panel is open (it has its own live status). */}
              {pilotTipVisible && !autopilotOpen && (
                <div className="absolute right-0 top-full z-30 mt-1.5 w-64 rounded-md border border-neutral-700 bg-neutral-900 p-2 text-left shadow-lg">
                  <div className="mb-1 flex items-center gap-1 text-[9px] font-medium uppercase tracking-wider text-emerald-400/80">
                    <Bot className="size-3" strokeWidth={2} />
                    {t("autopilot_heading")}
                    {autopilotThinking && (
                      <Loader2 className="ml-auto size-3 animate-spin text-neutral-400" />
                    )}
                  </div>
                  <p className="text-[11px] leading-snug text-neutral-300">
                    {autopilotReasoning || t("autopilot_thinking")}
                  </p>
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              aria-label={t("mobile_button")}
              title={t("mobile_button")}
              className="flex size-6 items-center justify-center rounded text-neutral-500 transition hover:bg-neutral-800 hover:text-neutral-200"
            >
              <Smartphone className="size-3.5" strokeWidth={1.75} />
            </button>
            {onToggleTerminal && (
              <button
                type="button"
                onClick={onToggleTerminal}
                aria-label={t("terminal_heading")}
                title={t("terminal_heading")}
                className={`flex size-6 items-center justify-center rounded transition ${
                  terminalOpen
                    ? "bg-neutral-800 text-neutral-100"
                    : "text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200"
                }`}
              >
                <SquareTerminal className="size-3.5" strokeWidth={1.75} />
              </button>
            )}
          </div>
        </header>
      )}

      {mobileOpen && <MobileTakeoverModal onClose={() => setMobileOpen(false)} />}

      {autopilotOpen && (
        <AutopilotPanel
          sessionId={sessionId}
          onClose={() => setAutopilotOpen(false)}
        />
      )}

      {error && (
        <p className="border-b border-red-900/50 bg-red-950/30 px-3 py-1.5 text-[11px] text-red-200">
          {error}
        </p>
      )}

      {apiError && (
        <div
          role="alert"
          className="flex items-start gap-2 border-b border-amber-800/60 bg-amber-950/40 px-3 py-1.5 text-[11px] text-amber-200"
        >
          <AlertTriangle
            className="mt-px size-3.5 shrink-0 text-amber-400"
            strokeWidth={2}
          />
          <div className="min-w-0">
            <p className="font-medium">{t("pure_api_error_title")}</p>
            <p className="text-amber-300/80">{t("pure_api_error_desc")}</p>
          </div>
          <button
            type="button"
            onClick={() => setApiError(false)}
            aria-label={t("pure_api_error_dismiss")}
            title={t("pure_api_error_dismiss")}
            className="ml-auto shrink-0 text-amber-400/70 hover:text-amber-200"
          >
            <X className="size-3.5" strokeWidth={2} />
          </button>
        </div>
      )}

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {termId ? (
          <TerminalView
            terminalId={termId}
            visible
            onExit={onPtyExit}
            onImagePaste={onTerminalImagePaste}
            onInput={onPtyInput}
            onOpenPath={onOpenPath}
          />
        ) : (
          <div className="flex h-full items-center justify-center text-[11px] text-neutral-500">
            {t("pure_spawning")}
          </div>
        )}
        {/* Takeover overlay: a phone owns the PTY. Block desktop interaction
            (the backend also rejects desktop input while locked) and offer to
            pull control back. The live output still renders underneath. */}
        {takenOver && (
          <div className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-neutral-950/70 backdrop-blur-[1px]">
            <Smartphone className="size-7 text-sky-400" strokeWidth={1.5} />
            <p className="text-[13px] font-medium text-neutral-100">
              {t("takeover_active")}
            </p>
            <p className="max-w-xs text-center text-[11px] text-neutral-400">
              {t("takeover_active_desc")}
            </p>
            <button
              type="button"
              onClick={forceRelease}
              className="rounded bg-neutral-200 px-3 py-1.5 text-[12px] font-medium text-neutral-900 hover:bg-white"
            >
              {t("takeover_resume")}
            </button>
          </div>
        )}
      </div>

      {/* Drop hint. Covers the whole panel (terminal included) since the drop
          handler sits on the section — anywhere is a valid target. Below the
          takeover overlay (z-30, drop disabled). */}
      {dragging && (
        <div className="pointer-events-none absolute inset-0 z-[25] flex items-center justify-center bg-neutral-950/70 backdrop-blur-[1px]">
          <div className="flex items-center gap-2 rounded-lg border border-dashed border-sky-600 bg-neutral-900/90 px-4 py-3 text-[12px] text-sky-200">
            <Paperclip className="size-4" strokeWidth={1.75} />
            {t("drop_files_hint")}
          </div>
        </div>
      )}

      <div className="flex flex-col gap-1.5 border-t border-neutral-800 bg-neutral-900 p-2">
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {attachments.map((a, i) => {
              const imageCount = attachments
                .slice(0, i + 1)
                .filter((x) => x.isImage).length;
              const fileCount = attachments
                .slice(0, i + 1)
                .filter((x) => !x.isImage).length;
              const label = a.isImage
                ? t("pure_chip_image", { n: imageCount })
                : t("pure_chip_file", { n: fileCount });
              return (
                <span
                  key={a.id}
                  title={a.path}
                  className="inline-flex items-center gap-1 rounded border border-neutral-700 bg-neutral-800/60 px-1.5 py-0.5 text-[11px] text-neutral-200"
                >
                  {a.isImage ? (
                    <ImageIcon className="size-3" strokeWidth={1.75} />
                  ) : (
                    <FileText className="size-3" strokeWidth={1.75} />
                  )}
                  {label}
                  <button
                    type="button"
                    onClick={() => removeAttachment(a.id)}
                    aria-label={t("pure_chip_remove")}
                    className="ml-0.5 text-neutral-500 hover:text-neutral-200"
                  >
                    <X className="size-3" strokeWidth={2} />
                  </button>
                </span>
              );
            })}
          </div>
        )}
        <div className="flex items-end gap-2">
        <textarea
          ref={taRef}
          value={composerValue}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => void onPaste(e)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
          rows={1}
          disabled={takenOver}
          placeholder={takenOver ? t("takeover_composer_locked") : t("pure_composer_placeholder")}
          className="max-h-32 min-h-[34px] flex-1 resize-none overflow-y-auto rounded border border-neutral-800 bg-neutral-950 px-2 py-1.5 text-[12px] text-neutral-200 outline-none focus:border-neutral-700 disabled:opacity-50"
        />
        {speech.supported && (
          <button
            type="button"
            onClick={onMicClick}
            aria-label={
              speech.listening
                ? autoSubmitArmed
                  ? t("speech_stop_autosubmit")
                  : t("voice_stop")
                : t("voice_start")
            }
            title={
              speech.listening
                ? autoSubmitArmed
                  ? t("speech_listening_autosubmit")
                  : t("voice_stop")
                : `${t("voice_start")} · ${t("speech_autosubmit_hint")} · ${t("speech_cambio_hint")}`
            }
            className={`flex size-[34px] items-center justify-center rounded border ${
              speech.listening
                ? autoSubmitArmed
                  ? "border-sky-700 bg-sky-950/40 text-sky-300"
                  : "border-red-700 bg-red-950/40 text-red-300"
                : "border-neutral-700 text-neutral-300 hover:bg-neutral-800"
            }`}
          >
            {speech.listening ? (
              <MicOff className="size-4" strokeWidth={1.75} />
            ) : (
              <Mic className="size-4" strokeWidth={1.75} />
            )}
          </button>
        )}
        <button
          type="button"
          onClick={() => void pickAttachment()}
          aria-label={t("pure_attach")}
          title={t("pure_attach_hint")}
          className="flex size-[34px] items-center justify-center rounded border border-neutral-700 text-neutral-300 hover:bg-neutral-800"
        >
          <Paperclip className="size-4" strokeWidth={1.75} />
        </button>
        <button
          type="button"
          onClick={submit}
          aria-label={t("send")}
          title={t("send")}
          className="flex size-[34px] items-center justify-center rounded bg-neutral-200 text-neutral-900 hover:bg-white"
        >
          <Send className="size-4" strokeWidth={1.75} />
        </button>
        </div>
      </div>

      {openTarget && (
        <FileViewerModal
          projectId={openProjectId}
          worktreeId={openTarget.worktreeId}
          relPath={openTarget.relPath}
          onClose={() => setOpenTarget(null)}
        />
      )}
    </section>
  );
}
