import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pencil, Plus, X } from "lucide-react";
import { Terminal, type IDisposable, type ILink } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { openExternal, trimUrl, URL_RE } from "~/lib/links.tsx";
import "@xterm/xterm/css/xterm.css";
import {
  type TerminalInfo,
  onTerminalExit,
  onTerminalOutput,
  terminalAttach,
  terminalKill,
  terminalList,
  terminalRename,
  terminalResize,
  terminalSpawn,
  terminalWrite,
} from "~/ipc/terminal.ts";
import {
  TERM_FONT_DEFAULT,
  useAppSettingsStore,
} from "~/stores/appSettingsStore.ts";
import { useTerminalDockStore } from "~/stores/terminalDockStore.ts";
import { PromptDialog } from "~/components/PromptDialog.tsx";

interface DockProps {
  sessionId: string;
  onClose?: () => void;
}

/**
 * Multi-terminal dock for the active session. Each tab owns one PTY; PTYs
 * survive tab switches and stay running until the user explicitly kills
 * them or closes the session. Closing the dock (X) does not kill PTYs.
 */
export function TerminalPanel({ sessionId, onClose }: DockProps) {
  const { t } = useTranslation("chat");
  const [tabs, setTabs] = useState<TerminalInfo[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; current: string } | null>(
    null,
  );

  // Set once we've made the first-load auto-spawn decision for a session.
  // Crucially armed inside `refresh` (not only when *this* panel auto-spawns)
  // so that if tabs already exist — surviving shells, or ones spawned out of
  // band by an action — closing every tab later does NOT trigger a respawn.
  const autoSpawnedRef = useRef<string | null>(null);

  const spawnNew = useCallback(
    async (command?: string) => {
      try {
        const info = await terminalSpawn({
          session_id: sessionId,
          cols: 80,
          rows: 24,
        });
        setTabs((prev) => [...prev, info]);
        setActiveId(info.id);
        setError(null);
        if (command) {
          await terminalWrite({ id: info.id, data: `${command}\r` });
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [sessionId],
  );

  const refresh = useCallback(async () => {
    try {
      // The dock only hosts auxiliary shells. The pure-mode claude TUI PTY is
      // owned by its own pane (PureClaudePanel) — attaching a second xterm to
      // it here would fight over resize and garble both renders.
      const rows = (await terminalList({ session_id: sessionId })).filter(
        (r) => r.kind !== "claude",
      );
      setTabs(rows);
      setActiveId((cur) => {
        if (cur && rows.some((r) => r.id === cur)) return cur;
        return rows[0]?.id ?? null;
      });
      // First load for this session decides whether to seed a starter shell.
      // Made exactly once (the ref then stays armed), so closing every tab
      // afterwards won't respawn. Skipped when a command request is already
      // queued — that request will create the tab, so an empty one would be a
      // spurious extra.
      if (autoSpawnedRef.current !== sessionId) {
        autoSpawnedRef.current = sessionId;
        const hasPending = useTerminalDockStore
          .getState()
          .requests.some((r) => r.sessionId === sessionId);
        if (rows.length === 0 && !hasPending) {
          void spawnNew();
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [sessionId, spawnNew]);

  // Whenever the session changes, refresh from the backend's source of truth.
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Drain queued command requests (PTY actions / auto-run) into real tabs that
  // this dock owns, so they show up immediately instead of only after an
  // unrelated refresh. Arming `autoSpawnedRef` here too keeps the starter-shell
  // logic from also adding an empty tab.
  const dockRequests = useTerminalDockStore((s) => s.requests);
  const takeRequests = useTerminalDockStore((s) => s.take);
  useEffect(() => {
    if (!dockRequests.some((r) => r.sessionId === sessionId)) return;
    autoSpawnedRef.current = sessionId;
    for (const req of takeRequests(sessionId)) {
      void spawnNew(req.command);
    }
  }, [dockRequests, sessionId, takeRequests, spawnNew]);

  const closeTab = (id: string) => {
    setTabs((prev) => {
      const next = prev.filter((t) => t.id !== id);
      setActiveId((cur) => {
        if (cur !== id) return cur;
        return next[0]?.id ?? null;
      });
      return next;
    });
    void terminalKill({ id }).catch(() => {});
  };

  // `window.prompt` is a no-op in WebView2 — the new title comes from a
  // `PromptDialog` instead.
  const renameTab = (id: string, current: string) => {
    setRenaming({ id, current });
  };

  const submitRename = async (next: string) => {
    const target = renaming;
    setRenaming(null);
    if (!target) return;
    const trimmed = next.trim();
    if (!trimmed || trimmed === target.current) return;
    try {
      await terminalRename({ id: target.id, title: trimmed });
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === target.id ? { ...tab, title: trimmed } : tab,
        ),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <section className="flex h-full min-h-0 flex-col border-t border-neutral-800 bg-neutral-950">
      <header className="flex items-stretch border-b border-neutral-800 bg-neutral-900">
        <div className="flex flex-1 items-stretch overflow-x-auto">
          {tabs.map((tab) => {
            const isActive = tab.id === activeId;
            return (
              <div
                key={tab.id}
                className={`group relative flex shrink-0 items-center border-r border-neutral-800 text-[11px] transition ${
                  isActive
                    ? "bg-neutral-950 text-neutral-100"
                    : "text-neutral-400 hover:bg-neutral-900 hover:text-neutral-200"
                }`}
              >
                <button
                  type="button"
                  onClick={() => setActiveId(tab.id)}
                  onDoubleClick={() => renameTab(tab.id, tab.title)}
                  className="flex items-center gap-1.5 py-1.5 pl-2 pr-12"
                  title={tab.cwd}
                >
                  <span className="size-1.5 rounded-full bg-emerald-500/80" />
                  <span className="max-w-[140px] truncate">{tab.title}</span>
                </button>
                <div className="pointer-events-none absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition group-hover:pointer-events-auto group-hover:opacity-100">
                  <button
                    type="button"
                    onClick={() => renameTab(tab.id, tab.title)}
                    aria-label={t("terminal_rename")}
                    title={t("terminal_rename")}
                    className="flex size-4 items-center justify-center rounded text-neutral-500 transition hover:bg-neutral-700 hover:text-neutral-200"
                  >
                    <Pencil className="size-2.5" strokeWidth={1.75} />
                  </button>
                  <button
                    type="button"
                    onClick={() => closeTab(tab.id)}
                    aria-label={t("terminal_close_tab")}
                    title={t("terminal_close_tab")}
                    className="flex size-4 items-center justify-center rounded text-neutral-500 transition hover:bg-red-950/40 hover:text-red-300"
                  >
                    <X className="size-2.5" strokeWidth={2} />
                  </button>
                </div>
              </div>
            );
          })}
          <button
            type="button"
            onClick={() => void spawnNew()}
            aria-label={t("terminal_new_tab")}
            title={t("terminal_new_tab")}
            className="flex size-7 items-center justify-center self-center text-neutral-500 hover:text-neutral-200"
          >
            <Plus className="size-3.5" strokeWidth={1.75} />
          </button>
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="hide terminal"
            title={t("terminal_hide")}
            className="flex size-9 items-center justify-center text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200"
          >
            <X className="size-3.5" strokeWidth={1.75} />
          </button>
        )}
      </header>
      {error && (
        <p className="border-b border-red-900/50 bg-red-950/30 px-3 py-1.5 text-[11px] text-red-200">
          {t("terminal_error", { message: error })}
        </p>
      )}
      <div className="relative min-h-0 flex-1">
        {tabs.map((tab) => (
          <TerminalView
            key={tab.id}
            terminalId={tab.id}
            visible={tab.id === activeId}
            onExit={refresh}
          />
        ))}
        {tabs.length === 0 && !error && (
          <div className="flex h-full items-center justify-center text-[11px] text-neutral-500">
            {t("terminal_empty_dock")}
          </div>
        )}
      </div>
      {renaming && (
        <PromptDialog
          title={t("terminal_rename_prompt")}
          initial={renaming.current}
          onSubmit={(v) => void submitRename(v)}
          onClose={() => setRenaming(null)}
        />
      )}
    </section>
  );
}

interface ViewProps {
  terminalId: string;
  visible: boolean;
  onExit?: () => void;
  /**
   * Called when an image is pasted (Ctrl/Cmd+V) while the terminal is focused.
   * xterm has no native image-paste path — claude CLI can't ingest clipboard
   * bitmaps directly — so the host saves the blob to a file and injects the
   * resulting `@path` ref into the PTY. Text paste is left to xterm.
   */
  onImagePaste?: (file: File) => void | Promise<void>;
  /** Raw keystroke bytes the user typed into the terminal (mirrors PTY input). */
  onInput?: (data: string) => void;
  /** Fired on each *live* PTY output chunk (not during the attach replay). */
  onOutput?: (data: string) => void;
  /**
   * Ctrl/Cmd+click on a detected file path in the terminal. Receives the raw
   * matched token (may carry a trailing `:line[:col]`); the host resolves it
   * against the PTY's cwd and opens it. When omitted, paths are not linkified.
   */
  onOpenPath?: (rawPath: string) => void;
}

// Path-like tokens: require at least one separator and a trailing extension so
// version strings ("v2.1.150") and prose ("Opus 4.7") aren't linkified. Allows
// an optional drive ("C:\"), leading "./" / "../" / "/", a UNC lead
// ("\\wsl.localhost\Ubuntu\…", "\\wsl$\…") and a ":line[:col]" suffix. `g`
// flag → reset `lastIndex` is implicit since we re-run per line.
const PATH_RE =
  /(?:[A-Za-z]:[\\/])?(?:\.{0,2}[\\/]{1,2})?(?:[\w.@~+$-]+[\\/])+[\w.@+-]+\.[A-Za-z0-9]{1,12}(?::\d+(?::\d+)?)?/g;

// http(s) URLs use `URL_RE` / `trimUrl` from `~/lib/links.tsx`. Unlike file
// paths, URLs are linkified in every terminal (dock shells included), so that
// provider is always registered.

// A token broken across rows. xterm marks its own soft wraps (`isWrapped`), but
// the claude TUI hard-wraps itself: a word longer than its text box is cut at
// the box edge and continued on the next row after a newline + the block's
// indent. The box can be a good deal narrower than the terminal (wide panels),
// so its edge is not `term.cols` — it is estimated as the widest row in a
// window around the hovered one. A row is treated as continuing when its last
// non-blank cell sits within HARD_WRAP_SLACK columns of that edge and the
// words on either side of the break are together too long to have fit in the
// box — a broken token is by definition longer than the box, while ordinary
// word-wrapped prose never is, so its rows aren't glued together.
const HARD_WRAP_SLACK = 8;
/** Rows joined in each direction around the hovered one. */
const MAX_JOIN_ROWS = 4;
/** Rows scanned in each direction to estimate the TUI box edge. */
const EDGE_WINDOW_ROWS = 8;

/** One buffer row as text, with the 1-based column of each code unit. */
interface RowText {
  text: string;
  xs: number[];
}

/**
 * The hovered row plus the rows it wraps into / from, joined into one string
 * for link matching. `pos[i]` is the buffer cell (1-based x, 1-based y) of
 * `text[i]`, so a match maps back to a (possibly multi-row) link range.
 */
function logicalLine(
  term: Terminal,
  bufferLineNumber: number,
): { text: string; pos: { x: number; y: number }[] } | null {
  const buf = term.buffer.active;
  const cols = term.cols;
  const scratch = buf.getNullCell();
  const rows = new Map<number, RowText | null>();
  // Cell-walk rather than translateToString: wide glyphs (⏺, emoji) take two
  // cells but one string slot, so string offsets drift from columns.
  const row = (y: number): RowText | null => {
    if (rows.has(y)) return rows.get(y) ?? null;
    const line = buf.getLine(y);
    let out: RowText | null = null;
    if (line) {
      let text = "";
      const xs: number[] = [];
      for (let x = 0; x < cols; x++) {
        const cell = line.getCell(x, scratch);
        if (!cell) break;
        if (cell.getWidth() === 0) continue; // trailing half of a wide glyph
        const ch = cell.getChars() || " ";
        for (let i = 0; i < ch.length; i++) {
          text += ch[i];
          xs.push(x + 1);
        }
      }
      out = { text, xs };
    }
    rows.set(y, out);
    return out;
  };
  /** Column of row `y`'s last non-blank cell (0 when blank/missing). */
  const lastCol = (y: number): number => {
    const r = row(y);
    if (!r) return 0;
    const body = r.text.trimEnd();
    return body ? (r.xs[body.length - 1] ?? 0) : 0;
  };

  const y0 = bufferLineNumber - 1;
  // The TUI box edge: widest row nearby. Never wider than the terminal.
  let edge = 0;
  const yMax = Math.min(buf.length - 1, y0 + EDGE_WINDOW_ROWS);
  for (let y = Math.max(0, y0 - EDGE_WINDOW_ROWS); y <= yMax; y++) {
    edge = Math.max(edge, lastCol(y));
  }
  edge = Math.min(edge, cols);
  const minWrapCol = edge - HARD_WRAP_SLACK;

  // How row `y` flows into row `y + 1`: "soft" (xterm wrap, cells contiguous),
  // "hard" (TUI wrap, trailing blanks / next row's indent dropped) or null.
  const flow = (y: number): "soft" | "hard" | null => {
    const next = buf.getLine(y + 1);
    if (!next) return null;
    if (next.isWrapped) return "soft";
    const cur = row(y);
    const nxt = row(y + 1);
    if (!cur || !nxt) return null;
    const body = cur.text.trimEnd();
    if (!body) return null;
    if (lastCol(y) < minWrapCol) return null;
    const tail = /\S+$/.exec(body)?.[0] ?? "";
    const head = /^\s*(\S*)/.exec(nxt.text)?.[1] ?? "";
    if (!head) return null;
    return tail.length + head.length > minWrapCol ? "hard" : null;
  };

  let start = y0;
  while (start > 0 && y0 - start < MAX_JOIN_ROWS && flow(start - 1)) start--;
  let end = y0;
  while (end - y0 < MAX_JOIN_ROWS && flow(end)) end++;

  let text = "";
  const pos: { x: number; y: number }[] = [];
  for (let y = start; y <= end; y++) {
    const r = row(y);
    if (!r) return null;
    let from = 0;
    let to = r.text.length;
    if (y > start && flow(y - 1) === "hard") {
      from = r.text.length - r.text.trimStart().length;
    }
    if (y === end || flow(y) === "hard") to = r.text.trimEnd().length;
    for (let i = from; i < to; i++) {
      text += r.text[i];
      pos.push({ x: r.xs[i] ?? 1, y: y + 1 });
    }
  }
  return { text, pos };
}

/**
 * Run `re` over the logical line around `bufferLineNumber` and return the
 * matches that touch that row, as link ranges. `trim` may shorten a match
 * (URL trailing punctuation); empty results are dropped.
 */
function wrappedMatches(
  term: Terminal,
  bufferLineNumber: number,
  re: RegExp,
  trim: (raw: string) => string = (raw) => raw,
): { text: string; range: ILink["range"] }[] {
  const logical = logicalLine(term, bufferLineNumber);
  if (!logical) return [];
  const out: { text: string; range: ILink["range"] }[] = [];
  re.lastIndex = 0;
  for (let m = re.exec(logical.text); m; m = re.exec(logical.text)) {
    const text = trim(m[0]);
    if (!text) continue;
    const start = logical.pos[m.index];
    const end = logical.pos[m.index + text.length - 1];
    if (!start || !end) continue;
    if (start.y > bufferLineNumber || end.y < bufferLineNumber) continue;
    out.push({ text, range: { start, end } });
  }
  return out;
}

interface LiveTerminal {
  term: Terminal;
  /** Live getter — the addon is nulled on GL context loss. */
  webgl: () => WebglAddon | null;
}

/**
 * Every mounted xterm. Several are alive at once (dock tabs stay mounted, the
 * pure-claude panel and multi-view mount their own), and they all share one
 * WebGL glyph atlas: xterm caches a single atlas per (font, size, theme, DPR)
 * config and hands that same object to every terminal whose config matches.
 */
const liveTerminals = new Set<LiveTerminal>();

/** Last app-wide atlas clear, for the idle-rebuild budget below. */
let lastAtlasClearAt = Date.now();

/**
 * Clear the glyph atlas and repaint EVERY live terminal.
 *
 * Never call `WebglAddon.clearTextureAtlas()` on a single terminal: it wipes
 * the shared atlas pages but only clears the calling renderer's cell model, so
 * every other live terminal keeps a model full of texture coordinates into
 * pages that are then repacked with different glyphs — its cells paint
 * whatever glyph now sits at those coordinates (garbled text on a correct
 * grid) until something forces it to rebuild the model. xterm's own atlas page
 * merge avoids this by raising an atlas-wide "clear the model" flag; the public
 * `clearTextureAtlas` path does not.
 *
 * Clearing is idempotent across terminals sharing one atlas (the second call
 * no-ops on an already-empty atlas), so this loops over all of them rather
 * than tracking which atlas belongs to whom.
 *
 * Coalesced to one run per frame: a global change (font size, DPR) resyncs
 * every mounted terminal at once, and each of those would otherwise clear and
 * repaint all the others.
 */
let atlasClearFrame = 0;

function clearSharedAtlas(): void {
  if (atlasClearFrame) return;
  atlasClearFrame = requestAnimationFrame(() => {
    atlasClearFrame = 0;
    for (const entry of liveTerminals) {
      try {
        entry.webgl()?.clearTextureAtlas();
      } catch {
        /* noop */
      }
    }
    for (const entry of liveTerminals) {
      try {
        entry.term.refresh(0, entry.term.rows - 1);
      } catch {
        /* noop */
      }
    }
    lastAtlasClearAt = Date.now();
  });
}

/** Window event carrying a manual "redraw this terminal" request. */
const REDRAW_EVENT = "oxyris:terminal-redraw";

/**
 * Manual repair for a garbled terminal — what a window resize used to be the
 * only cure for. With `terminalId`, redraws that terminal; without one (the F5
 * shortcut), every terminal currently on screen.
 */
export function requestTerminalRedraw(terminalId?: string): void {
  window.dispatchEvent(
    new CustomEvent<{ id?: string }>(REDRAW_EVENT, {
      detail: terminalId ? { id: terminalId } : {},
    }),
  );
}

/**
 * Renders one xterm bound to an already-spawned PTY. Stays mounted across
 * tab switches (just toggles `visible`) so scrollback is preserved. Exported
 * so the Pure-mode panel can reuse the exact replay/live/resize plumbing.
 */
export function TerminalView({
  terminalId,
  visible,
  onExit,
  onImagePaste,
  onInput,
  onOutput,
  onOpenPath,
}: ViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  // Full renderer resync (re-measure char cell, rebuild glyph atlas, re-fit,
  // repaint). Installed by the mount effect; called by anything outside it that
  // can change the cell size or invalidate the atlas.
  const hardResyncRef = useRef<(() => void) | null>(null);
  // Cheap counterpart: re-fit + repaint, escalating to the full resync only
  // when the cell geometry actually drifted. Used by the paths that fire on
  // every tab switch, where a hard resync would re-rasterize the whole shared
  // atlas (and force a repaint of every other terminal) for nothing.
  const softResyncRef = useRef<(() => void) | null>(null);
  // Global terminal zoom. Kept in a ref too so the keydown/wheel handlers wired
  // once at mount read the latest size without rebuilding the terminal.
  const fontSize = useAppSettingsStore((s) => s.terminalFontSize);
  const fontSizeRef = useRef(fontSize);
  // Transient zoom badge (bottom-left). `null` = hidden; set to the new px on
  // change, then cleared after a beat.
  const [zoomBadge, setZoomBadge] = useState<number | null>(null);
  const zoomBadgeTimer = useRef<number | undefined>(undefined);
  // Held in refs so the listeners always see the latest callbacks without
  // rebuilding the whole terminal when their identity changes.
  const onImagePasteRef = useRef(onImagePaste);
  const onInputRef = useRef(onInput);
  const onOutputRef = useRef(onOutput);
  const onOpenPathRef = useRef(onOpenPath);
  // Read by the redraw listener wired once at mount (F5 targets only the
  // terminals actually on screen).
  const visibleRef = useRef(visible);
  useEffect(() => {
    onImagePasteRef.current = onImagePaste;
    onInputRef.current = onInput;
    onOutputRef.current = onOutput;
    onOpenPathRef.current = onOpenPath;
  }, [onImagePaste, onInput, onOutput, onOpenPath]);
  useEffect(() => {
    visibleRef.current = visible;
  }, [visible]);

  useEffect(() => {
    const mount = containerRef.current;
    if (!mount) return;

    const term = new Terminal({
      fontFamily:
        '"JetBrains Mono", "Cascadia Code", ui-monospace, SFMono-Regular, "SF Mono", Consolas, monospace',
      fontSize: fontSizeRef.current,
      theme: {
        background: "#19191c",
        foreground: "#dfe1e5",
        // Muted, thin, non-blinking cursor. The claude TUI repaints its spinner
        // line ~10×/sec and the old blinking blue *block* (#3574f0) got smeared
        // along it as a flickering square — and showed as a fat block at the
        // input tail. A dim bar reads as a caret, not a square, and
        // `cursorInactiveStyle: "none"` removes it entirely while focus is in
        // the composer (the common case during a "thinking" turn).
        cursor: "#5b6270",
        cursorAccent: "#19191c",
      },
      cursorBlink: false,
      cursorStyle: "bar",
      cursorInactiveStyle: "none",
      // Deep scrollback: a `cargo run`/build flood blows past a few thousand
      // lines, and pure-claude renders inline (normal buffer) so this cap is
      // exactly how far back the user can scroll. Kept in step with the backend
      // replay cap (REPLAY_CAP_BYTES) so a tab-switch re-attach doesn't truncate.
      scrollback: 50000,
      // `term.unicode` (below) is a proposed API.
      allowProposedApi: true,
      // OSC 8 hyperlinks. The claude TUI emits its URLs as real hyperlinks
      // (the dashed underline), and xterm's built-in provider for those wins
      // over ours. Its default handler is `confirm()` + `window.open`, which
      // does nothing inside the WebView — route it to the system browser
      // instead. The escape carries the whole URL, so a link the TUI broke
      // across rows opens complete from any of its rows.
      linkHandler: {
        activate: (_event, uri) => openTerminalUrl(uri),
      },
    });
    // A plain click opens a URL; a click that ends a drag-selection doesn't.
    const openTerminalUrl = (url: string) => {
      if (term.hasSelection()) return;
      openExternal(url);
    };
    const fit = new FitAddon();
    term.loadAddon(fit);
    // Unicode 11 cell widths. xterm defaults to Unicode 6 tables, where emoji
    // and symbols like ✅ / ⏺ are one cell wide; the claude TUI (string-width)
    // lays its frame out with them two wide. Every such glyph then shifted the
    // rest of its line by a cell and the TUI's in-place cursor moves landed on
    // the wrong columns — the "letters scramble until I resize" bug (a resize
    // only helped because the TUI repaints its whole frame on SIGWINCH).
    try {
      term.loadAddon(new Unicode11Addon());
      term.unicode.activeVersion = "11";
    } catch {
      /* keep the default tables */
    }
    term.open(mount);
    termRef.current = term;
    fitRef.current = fit;

    // GPU renderer. The claude TUI repaints its spinner/status block ~10×/sec;
    // xterm's default DOM renderer tears colored spans on those rapid redraws
    // (visible flicker on the blue "thinking" text). WebGL repaints atomically,
    // killing the flicker. Guarded: if WebGL is unavailable (or the GL context
    // is later lost) we dispose the addon and fall back to the DOM renderer.
    // Held so the font-load refit can rebuild the glyph atlas (see below).
    // Null when WebGL is unavailable or its context was lost.
    let webgl: WebglAddon | null = null;
    try {
      const gl = new WebglAddon();
      gl.onContextLoss(() => {
        gl.dispose();
        webgl = null;
        // Disposing swaps in the DOM renderer against a canvas that still holds
        // the last (now frozen) GL frame. Re-measure + repaint so the fallback
        // paints the real buffer instead of leaving the dead frame on screen.
        hardResyncRef.current?.();
      });
      term.loadAddon(gl);
      webgl = gl;
    } catch {
      /* no WebGL — DOM renderer stays in place */
    }

    // Join the registry so an atlas clear anywhere in the app repaints this
    // terminal too (see `clearSharedAtlas`).
    const liveEntry: LiveTerminal = { term, webgl: () => webgl };
    liveTerminals.add(liveEntry);

    // Linkify http(s) URLs so a click opens them in the system browser
    // (via the opener plugin — it escapes the URL, so query strings with `&`
    // are safe). Always on, independent of the file-path provider below.
    //
    // Registered first on purpose: xterm resolves the hovered cell to the
    // first provider (in registration order) that returns a link for it, and
    // PATH_RE also matches the inside of a URL ("/github.com/x/y.io" — it
    // stops at the last dotted segment), which would turn a URL into a
    // broken file-path link ending mid-way.
    const urlLinkProvider = term.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        const links: ILink[] = wrappedMatches(
          term,
          bufferLineNumber,
          URL_RE,
          trimUrl,
        ).map(({ text, range }) => ({
          text,
          range,
          decorations: { pointerCursor: true, underline: true },
          activate: (_event: MouseEvent, token: string) =>
            openTerminalUrl(token),
        }));
        callback(links.length ? links : undefined);
      },
    });

    // Linkify file paths so Ctrl/Cmd+click opens them (the host resolves the
    // token against the PTY's cwd). Decorations are only emitted when a handler
    // is wired, so plain dock terminals show no spurious underlines. Loses to
    // the URL provider above where the two overlap.
    const linkProvider = term.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        if (!onOpenPathRef.current) return callback(undefined);
        const links: ILink[] = wrappedMatches(
          term,
          bufferLineNumber,
          PATH_RE,
        ).map(({ text, range }) => ({
          text,
          range,
          decorations: { pointerCursor: true, underline: true },
          activate: (event: MouseEvent, token: string) => {
            if (!(event.ctrlKey || event.metaKey)) return;
            onOpenPathRef.current?.(token);
          },
        }));
        callback(links.length ? links : undefined);
      },
    });

    // Route a pasted image to the host exactly once. Both the Ctrl+Shift+V
    // keydown (async clipboard read, below) and `onPasteCapture` (native paste)
    // can fire for the same paste, so debounce: the second call within the
    // window is dropped.
    let lastImageRoute = 0;
    // Ctrl+C burst tracking. A lone Ctrl+C copies the selection (so it can't be
    // fat-fingered into interrupting claude); pressing it again within the
    // window forwards SIGINT (\x03) to the PTY, and every further press in the
    // burst keeps forwarding. Gaps longer than the window reset to "copy".
    const CTRL_C_BURST_MS = 500;
    let lastCtrlC = 0;
    // Last non-empty selection. The claude TUI repaints its spinner/status line
    // ~10×/sec; those in-place rewrites make xterm drop the active selection, so
    // by the time the user reaches for Ctrl+C / Ctrl+Shift+C `getSelection()` is
    // often already "" and the copy was a silent no-op. Cache the selection the
    // instant it's made (mouse-up) and copy current-or-cached so a repaint
    // between select and keypress can't eat it.
    let lastSelection = "";
    const selDisposable = term.onSelectionChange(() => {
      const s = term.getSelection();
      if (s) lastSelection = s;
    });
    const routeImage = (file: File) => {
      const now = Date.now();
      if (now - lastImageRoute < 500) return;
      lastImageRoute = now;
      void onImagePasteRef.current?.(file);
    };

    // Ctrl+C in a terminal is SIGINT (interrupts claude), so it can't be copy.
    // Bind the conventional terminal shortcuts instead: Ctrl+Shift+C copies the
    // selection; Ctrl+V / Ctrl+Shift+V pastes (image → @path ref, else text).
    // Returning false stops xterm from forwarding the keystroke to the PTY.
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      // Zoom: Ctrl +/- steps the shared font size, Ctrl+0 resets. Shift is
      // ignored on Equal/Minus so the "+" key (Shift+Equal on most layouts)
      // also zooms in. Swallow the keystroke so it never reaches the PTY.
      if (e.ctrlKey && !e.altKey && !e.metaKey) {
        const store = useAppSettingsStore.getState();
        if (e.code === "Equal" || e.code === "NumpadAdd") {
          store.bumpTerminalFontSize(1);
          return false;
        }
        if (e.code === "Minus" || e.code === "NumpadSubtract") {
          store.bumpTerminalFontSize(-1);
          return false;
        }
        if (e.code === "Digit0" || e.code === "Numpad0") {
          store.resetTerminalFontSize();
          return false;
        }
        // Paste on Ctrl+V *and* Ctrl+Shift+V. Plain Ctrl+V is what users
        // expect, but if it reaches the PTY it's forwarded as \x16 and the
        // browser's native paste never fires — so it was previously a no-op
        // and only the Shift variant worked. Handle it here, before the
        // ctrl+shift `combo` gate below.
        if (e.code === "KeyV") {
          // Images only. A screenshot lives on the clipboard as a bitmap,
          // which WebView2's native `paste` event does NOT expose as a file
          // item — only the async Clipboard API reconstitutes it as image/png
          // — so read it here and route to the host (deduped via `routeImage`
          // against any native paste that also catches a real image *file*).
          // We deliberately do NOT write text here: returning false stops
          // xterm forwarding the keystroke to the PTY but leaves the native
          // paste untouched, so xterm pastes the text once. The old code
          // wrote text too and the keydown preventDefault does NOT reliably
          // suppress the native paste in WebView2, so text landed twice.
          void (async () => {
            try {
              if (!navigator.clipboard.read || !onImagePasteRef.current) return;
              for (const ci of await navigator.clipboard.read()) {
                const imgType = ci.types.find((tp) => tp.startsWith("image/"));
                if (!imgType) continue;
                const blob = await ci.getType(imgType);
                const ext = imgType.split("/")[1] || "png";
                routeImage(new File([blob], `pasted.${ext}`, { type: imgType }));
                return;
              }
            } catch {
              /* no image / no permission — native paste handles text */
            }
          })();
          return false;
        }
        // Plain Ctrl+C: first press copies, consecutive presses interrupt.
        // (Ctrl+Shift+C below always copies, regardless of burst state.)
        if (e.code === "KeyC" && !e.shiftKey) {
          const now = Date.now();
          const consecutive = now - lastCtrlC < CTRL_C_BURST_MS;
          lastCtrlC = now;
          if (consecutive) {
            // Forward SIGINT to the PTY ourselves and swallow the keystroke so
            // xterm doesn't also send a second \x03.
            void terminalWrite({ id: terminalId, data: "\x03" });
            return false;
          }
          // First press in a burst: copy the selection, don't interrupt.
          const sel = term.getSelection() || lastSelection;
          if (sel) void navigator.clipboard.writeText(sel).catch(() => {});
          return false;
        }
      }
      const combo = e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey;
      if (!combo) return true;
      if (e.code === "KeyC") {
        const sel = term.getSelection() || lastSelection;
        if (sel) void navigator.clipboard.writeText(sel).catch(() => {});
        return false;
      }
      return true;
    });

    // Intercept image paste on xterm's hidden helper textarea. Capture phase +
    // stopPropagation so xterm's own (text-only) paste handler never sees it.
    // Non-image clipboards fall through to xterm untouched.
    const textarea = term.textarea;
    const onPasteCapture = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item && item.kind === "file" && item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (!file) continue;
          e.preventDefault();
          e.stopPropagation();
          routeImage(file);
          return;
        }
      }
    };
    textarea?.addEventListener("paste", onPasteCapture, { capture: true });

    // Ctrl+scroll zooms instead of scrolling the buffer. Capture phase +
    // preventDefault so xterm's wheel-scroll never sees it. Non-passive so
    // preventDefault is honored. One notch = one px step (sign-only — wheel
    // deltas vary wildly across devices, so we ignore magnitude).
    const onWheelZoom = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      useAppSettingsStore.getState().bumpTerminalFontSize(e.deltaY < 0 ? 1 : -1);
    };
    mount.addEventListener("wheel", onWheelZoom, {
      capture: true,
      passive: false,
    });

    const safeFit = () => {
      try {
        fit.fit();
      } catch {
        /* noop */
      }
    };
    const fitTimer = window.setTimeout(safeFit, 30);
    window.addEventListener("resize", safeFit);
    // Re-fit when the container itself changes size (not just the window) —
    // e.g. a composer growing with attachment chips above the terminal. Without
    // this the fixed-size canvas overflows and covers sibling content until the
    // next window resize.
    const ro = new ResizeObserver(() => safeFit());
    ro.observe(mount);

    let unlistenOut: (() => void) | null = null;
    let unlistenExit: (() => void) | null = null;
    let cancelled = false;

    // ---- renderer resync ---------------------------------------------------
    // Two repair levels for a terminal whose painted pixels drifted away from
    // the buffer. Until these existed, a manual window resize was the only
    // thing that fixed either symptom.
    //
    // `rebuildAtlas` (cheap) — throw away the WebGL glyph atlas and repaint
    // every row. Fixes skewed/overlapping glyphs: the claude TUI burns through
    // a huge number of fg/bg × glyph combos, and once the atlas fills up the
    // renderer starts drawing from evicted/stale tiles. No re-measure, so no
    // reflow — safe to run while the user is reading. Goes through
    // `clearSharedAtlas` because the atlas belongs to every terminal, not
    // this one.
    //
    // `hardResync` (full) — also forces xterm to re-measure the char cell and
    // re-fits. Needed whenever the *cell size* can have changed without the
    // container resizing (webfont swap, zoom, DPR change, GPU restore): the
    // canvas keeps `rows × oldCellHeight` pixels, overflows its box, and the
    // bottom row renders half-cut under the composer.
    const rebuildAtlas = () => {
      if (cancelled) return;
      if (!termRef.current) return;
      clearSharedAtlas();
    };

    // True when the char cell no longer matches the canvas: FitAddon's
    // proposal for the current box disagrees with the live cols/rows. Nothing
    // fires a ResizeObserver/window-resize in that case, so only a re-measure
    // plus re-fit repairs it (bottom row otherwise renders clipped).
    const geometryDrifted = () => {
      const term2 = termRef.current;
      if (!term2) return false;
      let dims: { cols: number; rows: number } | undefined;
      try {
        dims = fit.proposeDimensions();
      } catch {
        return false;
      }
      return (
        !!dims &&
        Number.isFinite(dims.cols) &&
        Number.isFinite(dims.rows) &&
        dims.cols > 0 &&
        dims.rows > 0 &&
        (dims.cols !== term2.cols || dims.rows !== term2.rows)
      );
    };

    // The terminal opens before the webfont ("JetBrains Mono") has loaded, so
    // xterm measures the char cell against the fallback font and bakes that
    // wrong cell width into the WebGL glyph atlas. A plain `fit()` on
    // fonts.ready is NOT enough: FitAddon reads xterm's *cached* char metrics,
    // so it neither re-measures the cell nor rebuilds the atlas — the glyphs
    // stay painted at the fallback size and overlap ("garbled until resize").
    // Reassigning a font option is the public trigger for a char re-measure;
    // that plus clearing the atlas rebuilds glyphs at the correct cell size.
    // Then fit (PTY lands on right cols/rows) and force a full repaint.
    const hardResync = () => {
      if (cancelled) return;
      const term2 = termRef.current;
      if (!term2) return;
      try {
        // xterm dedupes option writes (`rawOptions[k] !== v`), so re-assigning
        // the SAME family is a no-op. Toggle a trailing space instead — a
        // different string (fires the char re-measure) that CSS font-family
        // parsing treats identically, so nothing renders differently.
        const fam = term2.options.fontFamily ?? "";
        term2.options.fontFamily = fam.endsWith(" ") ? fam.trimEnd() : `${fam} `;
      } catch {
        /* noop */
      }
      safeFit();
      // App-wide: the re-measure above dropped THIS terminal onto a fresh
      // atlas, but the one it left is shared with the other terminals and may
      // still hold glyphs at the old cell size.
      clearSharedAtlas();
    };
    hardResyncRef.current = hardResync;

    // Cheap repair for a terminal coming back into view: re-fit and repaint
    // from the buffer. Escalates to the full resync only on real cell drift —
    // a hard resync re-rasterizes every glyph and repaints every other
    // terminal, far too much to run on each tab switch.
    const softResync = () => {
      if (cancelled) return;
      const term2 = termRef.current;
      if (!term2) return;
      if (geometryDrifted()) {
        hardResync();
        return;
      }
      safeFit();
      try {
        term2.refresh(0, term2.rows - 1);
      } catch {
        /* noop */
      }
    };
    softResyncRef.current = softResync;
    void document.fonts?.ready.then(hardResync);

    // Manual redraw (refresh button / F5): the renderer resync above, then
    // nudge the PTY one column narrower and back. Each size change is a
    // SIGWINCH, and the claude TUI answers it by repainting its whole frame —
    // which rebuilds the buffer itself, not just the pixels. That repaint is
    // what a manual window resize did; the resync alone can't fix content the
    // TUI wrote at the wrong columns. Final size is read live, so a re-fit that
    // landed in between still wins.
    let redrawTimer: number | undefined;
    const redraw = () => {
      if (cancelled) return;
      hardResync();
      window.clearTimeout(redrawTimer);
      redrawTimer = window.setTimeout(() => {
        if (cancelled || term.cols < 2) return;
        void terminalResize({ id: terminalId, cols: term.cols - 1, rows: term.rows })
          .then(() => new Promise((r) => setTimeout(r, 120)))
          .then(() => {
            if (cancelled) return;
            return terminalResize({ id: terminalId, cols: term.cols, rows: term.rows });
          })
          .catch(() => {});
      }, 100);
    };
    const onRedrawRequest = (e: Event) => {
      const id = (e as CustomEvent<{ id?: string }>).detail?.id;
      if (id ? id === terminalId : visibleRef.current) redraw();
    };
    window.addEventListener(REDRAW_EVENT, onRedrawRequest);

    // Display scaling changed (window dragged to a monitor with a different
    // DPR, or Windows scale changed). The atlas was rasterized at the old
    // ratio and every glyph now paints at the wrong scale. `matchMedia` on the
    // *current* dppx fires once, so re-arm it against the new ratio each time.
    let dprMedia: MediaQueryList | null = null;
    const onDprChange = () => {
      hardResync();
      armDpr();
    };
    const armDpr = () => {
      dprMedia?.removeEventListener("change", onDprChange);
      dprMedia = window.matchMedia(
        `(resolution: ${window.devicePixelRatio}dppx)`,
      );
      dprMedia.addEventListener("change", onDprChange);
    };
    armDpr();

    // WebView2 tears down GPU resources while the window is hidden/minimized
    // and does not always fire a WebGL context-loss event on restore — the
    // canvas comes back painted from a dead atlas. Resync on the way back in.
    const onVisibility = () => {
      if (document.visibilityState === "visible") softResync();
    };
    document.addEventListener("visibilitychange", onVisibility);
    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (!cancelled) safeFit();
      });
    });

    const dataHandlers: IDisposable[] = [];

    // WebGL ghost-cell fix. The claude TUI rewrites lines in place; the WebGL
    // renderer sometimes leaves stale glyphs on cells it failed to mark dirty,
    // so old text bleeds through until a resize forces a full repaint. The core
    // buffer is correct — only the renderer is stale — so once an output burst
    // settles we force-repaint every row from the buffer ONCE.
    //
    // The debounce window must be LONGER than the TUI's spinner cadence
    // (~10×/sec → ~100ms between frames); otherwise the timer fires in the gaps
    // between frames and we repaint ~10×/sec for nothing. 250ms means continuous
    // output keeps resetting the timer, so the repaint only fires on the genuine
    // quiet after a turn settles — exactly when ghosts are visible.
    const REPAINT_QUIET_MS = 250;
    // How long a glyph atlas may live before the next quiet gets a free
    // rebuild. Atlas corruption creeps in with usage, not with time, but usage
    // is unobservable from here — an idle-time rebuild every few minutes is
    // invisible (no reflow, one repaint) and keeps the drift from ever becoming
    // visible as "letters go crooked until I resize the window". The budget is
    // app-wide (`lastAtlasClearAt`): the atlas is shared, so N terminals must
    // not each spend their own rebuild on it.
    const ATLAS_MAX_AGE_MS = 5 * 60_000;
    let refreshTimer: number | undefined;
    const scheduleRepaint = () => {
      window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        // Never repaint while a selection is active: a forced refresh clears it,
        // breaking copy. Rows under a selection are static, so no ghosts there.
        if (term.hasSelection()) return;
        if (geometryDrifted()) {
          hardResync();
          return;
        }
        if (Date.now() - lastAtlasClearAt > ATLAS_MAX_AGE_MS) {
          rebuildAtlas();
          return;
        }
        try {
          term.refresh(0, term.rows - 1);
        } catch {
          /* noop */
        }
      }, REPAINT_QUIET_MS);
    };

    const safeWrite = (chunk: string) => {
      try {
        term.write(chunk);
      } catch {
        /* noop */
      }
      scheduleRepaint();
    };

    // Replay-then-live: until `terminalAttach` returns the snapshot of bytes
    // already emitted, queue live events. After replay, drop anything whose
    // `seq <= lastSeq` (already in the snapshot) and write the rest. This
    // closes the race where the backend reader emits before `listen()` has
    // finished registering for newly-spawned tabs.
    let attached = false;
    let lastSeq = 0;
    const pending: { seq: number; data: string }[] = [];

    void onTerminalOutput(terminalId, (seq, data) => {
      if (!attached) {
        pending.push({ seq, data });
        return;
      }
      if (seq <= lastSeq) return;
      lastSeq = seq;
      safeWrite(data);
      onOutputRef.current?.(data);
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenOut = fn;
    });

    void terminalAttach({ id: terminalId })
      .then((snap) => {
        if (cancelled) return;
        if (snap.data) safeWrite(snap.data);
        lastSeq = snap.last_seq;
        for (const ev of pending) {
          if (ev.seq <= lastSeq) continue;
          lastSeq = ev.seq;
          safeWrite(ev.data);
        }
        pending.length = 0;
        attached = true;
      })
      .catch(() => {
        // Snapshot failed (terminal already gone, etc) — fall back to live
        // stream only and accept any early bytes were lost.
        attached = true;
      });

    void onTerminalExit(terminalId, () => {
      safeWrite("\r\n\x1b[2m[process exited]\x1b[0m\r\n");
      onExit?.();
    }).then((fn) => {
      if (cancelled) fn();
      else unlistenExit = fn;
    });

    dataHandlers.push(
      term.onData((data) => {
        onInputRef.current?.(data);
        void terminalWrite({ id: terminalId, data }).catch(() => {});
      }),
    );

    let lastSize = { cols: term.cols || 80, rows: term.rows || 24 };
    let resizeTimer: number | undefined;
    dataHandlers.push(
      term.onResize(({ cols, rows }) => {
        if (cols === lastSize.cols && rows === lastSize.rows) return;
        lastSize = { cols, rows };
        window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(() => {
          void terminalResize({ id: terminalId, cols, rows }).catch(() => {});
        }, 80);
      }),
    );

    return () => {
      cancelled = true;
      window.clearTimeout(fitTimer);
      window.clearTimeout(resizeTimer);
      window.clearTimeout(refreshTimer);
      window.clearTimeout(redrawTimer);
      window.removeEventListener(REDRAW_EVENT, onRedrawRequest);
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      window.removeEventListener("resize", safeFit);
      document.removeEventListener("visibilitychange", onVisibility);
      dprMedia?.removeEventListener("change", onDprChange);
      liveTerminals.delete(liveEntry);
      hardResyncRef.current = null;
      softResyncRef.current = null;
      textarea?.removeEventListener("paste", onPasteCapture, { capture: true });
      mount.removeEventListener("wheel", onWheelZoom, { capture: true });
      ro.disconnect();
      try {
        dataHandlers.forEach((d) => d.dispose());
      } catch {
        /* noop */
      }
      if (unlistenOut) unlistenOut();
      if (unlistenExit) unlistenExit();
      try {
        linkProvider.dispose();
        urlLinkProvider.dispose();
        selDisposable.dispose();
      } catch {
        /* noop */
      }
      try {
        term.dispose();
      } catch {
        /* noop */
      }
      termRef.current = null;
      fitRef.current = null;
    };
  }, [terminalId, onExit]);

  // Apply zoom changes to the live terminal: resize the font, reflow the PTY to
  // the new cols/rows, and flash the badge. Skips the initial mount (the badge
  // shouldn't pop just from opening a terminal). Re-fit is deferred a frame so
  // xterm picks up the new char metrics before measuring.
  const fontMountedRef = useRef(false);
  useEffect(() => {
    fontSizeRef.current = fontSize;
    const term = termRef.current;
    if (!term) return;
    term.options.fontSize = fontSize;
    // Full resync, not a bare fit: a new font size means a new cell size, so
    // the atlas holds glyphs rasterized at the old one and FitAddon would
    // measure against xterm's cached metrics.
    const id = window.setTimeout(() => {
      hardResyncRef.current?.();
    }, 0);
    if (!fontMountedRef.current) {
      fontMountedRef.current = true;
      return () => window.clearTimeout(id);
    }
    setZoomBadge(fontSize);
    window.clearTimeout(zoomBadgeTimer.current);
    zoomBadgeTimer.current = window.setTimeout(() => setZoomBadge(null), 1200);
    return () => window.clearTimeout(id);
  }, [fontSize]);

  useEffect(() => () => window.clearTimeout(zoomBadgeTimer.current), []);

  // Resync when becoming visible — xterm needs a relayout pass, and a canvas
  // that sat hidden (other tab, minimized window) may come back with a cell
  // size measured while the box had no layout. Soft on purpose: tab switching
  // must not rebuild the shared glyph atlas (that repaints every other
  // terminal and re-rasterizes every glyph); the soft path escalates on its
  // own when the geometry really drifted.
  useEffect(() => {
    if (!visible) return;
    const id = window.setTimeout(() => {
      softResyncRef.current?.();
    }, 30);
    return () => window.clearTimeout(id);
  }, [visible]);

  return (
    <div className={`absolute inset-0 ${visible ? "" : "invisible"}`}>
      <div ref={containerRef} className="absolute inset-0 overflow-hidden p-2" />
      {zoomBadge !== null && (
        <div
          className="pointer-events-none absolute bottom-2 left-2 z-10 rounded bg-neutral-900/90 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-neutral-300 ring-1 ring-neutral-700"
          aria-live="polite"
        >
          {Math.round((zoomBadge / TERM_FONT_DEFAULT) * 100)}% · {zoomBadge}px
        </div>
      )}
    </div>
  );
}
