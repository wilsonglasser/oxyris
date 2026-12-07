import { type AnchorHTMLAttributes, memo, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";

// http(s) URLs. Stops at whitespace and quotes/brackets so a URL wrapped in
// parens or quotes doesn't drag the delimiter in. A trailing run of sentence
// punctuation (".,;:!?" and closing brackets) is trimmed off the match by
// `trimUrl` — those almost always belong to the prose, not the URL.
//
// Global regex: callers must not share `lastIndex` state — use `matchAll` (or
// re-run per line, as the terminal link provider does).
export const URL_RE = /https?:\/\/[^\s'"<>`]+/g;
export const URL_TRAILING_RE = /[.,;:!?)\]}>'"]+$/;

export function trimUrl(raw: string): string {
  return raw.replace(URL_TRAILING_RE, "");
}

/**
 * Open a web link in the system browser of the machine running Oxyris (the
 * Windows default browser — also for sessions whose `claude` runs inside a WSL
 * distro, which has no browser of its own to launch). Anything that isn't
 * http(s) is ignored, so text from a session can never launch another scheme.
 */
export function openExternal(url: string): void {
  if (!/^https?:\/\//i.test(url)) return;
  void openUrl(url).catch(() => {});
}

const LINK_CLASS =
  "cursor-pointer text-blue-400 underline decoration-blue-400/40 underline-offset-2 hover:decoration-blue-400";

/**
 * Markdown `a` override: http(s) links open in the system browser, `#`
 * anchors scroll, every other href is inert. Navigation is always prevented —
 * following a link inside the WebView would replace the app itself.
 */
export function ExternalLink({
  href,
  children,
  className,
  ...rest
}: AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown }) {
  delete rest.node;
  return (
    <a
      {...rest}
      href={href}
      title={href}
      className={className ?? LINK_CLASS}
      onClick={(e) => {
        // In-page anchors (a markdown preview's table of contents) just scroll.
        if (href?.startsWith("#")) return;
        e.preventDefault();
        if (href) openExternal(href);
      }}
    >
      {children}
    </a>
  );
}

/** Plain text with its http(s) URLs turned into clickable external links. */
export const Linkified = memo(function Linkified({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let last = 0;
  // Own regex instance: `matchAll` starts from the source's `lastIndex`, and
  // the shared one is also driven by the terminal's `exec` loop.
  for (const match of text.matchAll(new RegExp(URL_RE.source, "g"))) {
    const url = trimUrl(match[0]);
    const start = match.index;
    if (start > last) parts.push(text.slice(last, start));
    parts.push(
      <ExternalLink key={start} href={url}>
        {url}
      </ExternalLink>,
    );
    last = start + url.length;
  }
  if (parts.length === 0) return <>{text}</>;
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
});
