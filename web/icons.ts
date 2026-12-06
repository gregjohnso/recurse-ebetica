// SVG markup for Lit unsafeHTML and server-filled <svg data-icon> slots.
const outline = (body: string): string =>
  `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const PADLOCK_BODY =
  '<rect x="5" y="10.5" width="14" height="10" rx="2"/><circle cx="12" cy="14.6" r=".65" fill="currentColor" stroke="none"/><path d="M12 15v2.6"/>';

export const PEN_ICON = outline(
  '<path d="m16 3 5 5-12 12-6 1 1-6Z M14 5l5 5"/>',
);

export const PROMOTE_ICON = outline(
  '<path d="M12 15V3m-5 5 5-5 5 5M5 21h14"/>',
);
export const DELETE_ICON = outline(
  '<path d="M3 6h18M8 6V4h8v2m2 0v14H6V6M10 10v7m4-7v7"/>',
);
export const SHARE_ICON = outline(
  '<path d="M10 13a5 5 0 0 0 7.1 0l2.8-2.8a5 5 0 0 0-7.1-7.1L11.2 4.7M14 11a5 5 0 0 0-7.1 0l-2.8 2.8a5 5 0 0 0 7.1 7.1l1.6-1.6"/>',
);
export const TAKE_CONTROL_ICON = outline(
  `<path d="M8.5 10.5V7a3.5 3.5 0 0 1 7 0v3.5"/>${PADLOCK_BODY}`,
);
export const UP_ICON = outline('<path d="m15 18-6-6 6-6"/>');
export const ALERT_ICON =
  '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="10" y="3" width="4" height="12" rx="2"/><circle cx="12" cy="19.5" r="2.25"/></svg>';
export const MENU_ICON = outline('<path d="M4 6h16M4 12h16M4 18h16"/>');
export const CHEVRON_UP_ICON = outline('<path d="m6 15 6-6 6 6"/>');
export const CHEVRON_DOWN_ICON = outline('<path d="m6 9 6 6 6-6"/>');
export const REFRESH_ICON = outline(
  '<path d="M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 12-1l2 6M4 12l2 6a7 7 0 0 0 12-1"/>',
);
export const NEW_ICON = outline('<path d="M12 5v14M5 12h14"/>');
export const EXTERNAL_LINK_ICON = outline(
  '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
);
export const MORE_ICON =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>';
export const PANE_ICON = outline(
  '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M14 4v16"/>',
);
export const FILES_ICON = outline(
  '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
);
export const EXPLORER_ICON = outline(
  '<path d="M15 2H8a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7zM15 2v5h5M3 7v13a2 2 0 0 0 2 2h10"/>',
);
export const CHANGES_ICON = outline(
  '<path d="M6 3v12M18 9a9 9 0 0 1-9 9"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/>',
);
export const SIDE_ICON = outline(
  '<path d="M14 9a2 2 0 0 1-2 2H6l-3 3V5a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2Z"/><path d="M18 9h1a2 2 0 0 1 2 2v10l-3-3h-6a2 2 0 0 1-2-2v-1"/>',
);
export const ARTIFACTS_ICON = outline(
  '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M9 13h6M9 17h6"/>',
);
export const TIPS_ICON = outline(
  '<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5M9 18h6M10 22h4"/>',
);
export const TERMINAL_ICON = outline(
  '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/>',
);
// Settings categories and the phone list's chevron.
export const SETTINGS_CATEGORY_ICONS = {
  providers: outline(
    '<circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.7 12.3 9.3-9.3M16 7l3 3M13.5 9.5l2 2"/>',
  ),
  models: outline(
    '<path d="M12 3.5 13.9 9l5.6 1.9-5.6 1.9L12 18.5l-1.9-5.7-5.6-1.9L10.1 9z"/><path d="m19 15.5.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/>',
  ),
  agents: outline(
    '<path d="M9 3v5M15 3v5M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0zM12 17v4"/>',
  ),
  appearance: outline(
    '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none"/>',
  ),
  remotes: outline(
    '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  ),
  account: outline(
    '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7"/>',
  ),
  status: outline('<path d="M21 12a9 9 0 1 1-2.6-6.4"/>'),
  tips: TIPS_ICON,
};
export const CHEVRON_RIGHT_ICON = outline('<path d="m9 6 6 6-6 6"/>');
export const PERSON_ICON =
  '<svg class="pico" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10zm0 2c-5 0-9 2.7-9 6v2h18v-2c0-3.3-4-6-9-6z"/></svg>';

// Settings, queued messages, scroll to latest, attach, and send/stop.
export const SETTINGS_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06a1.65 1.65 0 001.82.33H9a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82V9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>`;
export const MESSAGE_ICON = `<svg class="message-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v12H8l-4 3V5z"/><path d="M8 9h8M8 13h5"/></svg>`;
export const SCROLL_DOWN_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M12 5v14M6 13l6 6 6-6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
export const ATTACH_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M21 12.5l-8.5 8.5a5 5 0 01-7-7L14 5.5a3.5 3.5 0 015 5l-8.5 8.5a2 2 0 01-3-3L15 8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
export const SEND_ICON = `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M12 19.5v-15M5.25 11.25 12 4.5l6.75 6.75" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
export const STOP_ICON = `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="1"/></svg>`;

// Pane header fullscreen toggle: arrows out, arrows in.
export const PANE_EXPAND_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>`;
export const CLOSE_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;
export const PANE_COMPRESS_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3"/></svg>`;

// Thread: usage bars, prompt inspector eye, block Expand/Collapse all, hide.
export const TOKENS_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 20V13"/><path d="M12 20V4"/><path d="M18 20V9"/></svg>`;
export const EYE_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`;
export const EXPAND_ALL_ICON = `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/></svg>`;
export const COLLAPSE_ALL_ICON = `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m7 20 5-5 5 5"/><path d="m7 4 5 5 5-5"/></svg>`;
export const HIDE_ICON = `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 15 6-6 6 6"/></svg>`;
// Disclosure caret: points right, turned down by CSS while open.
export const DISCLOSURE_ICON = `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>`;

// Copy buttons: copy, failed, copied.
export const COPY_ICON = `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
export const COPY_ERROR_ICON = `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v6"/><path d="M12 17h.01"/></svg>`;
export const CHECK_ICON = `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`;

// Files pane: back, previous/next file, jump to conversation, download, delete.
const line = (d: string): string =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
export const BACK_ICON = line("M19 12H5M12 19l-7-7 7-7");
export const PREVIOUS_ICON = line("m15 18-6-6 6-6");
export const NEXT_ICON = line("m9 18 6-6-6-6");
export const JUMP_ICON = line(
  "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
);
export const FILE_DOWNLOAD_ICON = line("M12 3v12M7 10l5 5 5-5M5 21h14");
export const FILE_DELETE_ICON = line(
  "M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v5M14 11v5",
);

// Sidebar status tags: taken over by the operator, safety review off.
export const NEEDS_INPUT_ICON = `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9"/></svg>`;
export const TAKEN_OVER_ICON = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8" stroke-dasharray="3.2 2.4"/></svg>`;
export const SAFETY_OFF_ICON = `<svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l9 16H3z"/><path d="M12 10v4"/><path d="M12 17h.01"/></svg>`;

// Reply attachments: download, file.
export const ATTACHMENT_DOWNLOAD_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m0 0 5-5m-5 5-5-5M5 21h14"/></svg>`;
export const ATTACHMENT_FILE_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H6v18h12V7z"/><path d="M14 3v4h4"/></svg>`;

// Artifacts pane: version history, download, delete.
export const ARTIFACT_HISTORY_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v5h5"/><path d="M3.05 13A9 9 0 106 5.3L3 8"/><path d="M12 7v5l3 2"/></svg>`;
export const ARTIFACT_DOWNLOAD_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 21h14"/></svg>`;
export const ARTIFACT_DELETE_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v5"/><path d="M14 11v5"/></svg>`;

// Sidebar action icons, keyed by the action names sidebar scripts use.
const ICON_PATHS: Record<string, string> = {
  archive:
    '<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10h14V9M10 13h4"/>',
  snooze:
    '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2 2M5 3 2 6M22 6l-3-3"/>',
  pin: '<path d="M12 17v5M9 3h6l-1 7 4 4H6l4-4z"/>',
  unpin: '<path d="M12 17v5M9 3h6l-1 7 4 4H6l4-4zM3 3l18 18"/>',
  restore: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5"/>',
  tag: '<path d="M3 12V3h9l9 9-9 9zM7.5 7.5h.01"/>',
  new: '<path d="M12 5v14M5 12h14"/>',
  read: '<path d="M3 9l9-6 9 6v12H3zM3 9l9 6 9-6"/>',
  unread:
    '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>',
};
export const actionIcon = (name: string): string =>
  outline(ICON_PATHS[name] ?? ICON_PATHS.tag);

// Sidebar agent-status glyphs (16×16 viewBox, bare round-cap strokes).
const STATUS_GLYPHS: Record<string, string> = {
  running:
    '<path d="M8 2.1A5.9 5.9 0 1 1 2.7 10.6" stroke="currentColor" stroke-width="1.95" stroke-linecap="round"/>',
  working:
    '<path d="M8 2.4A5.6 5.6 0 1 1 3.0 10.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" opacity="0.72"/>',
  waiting:
    '<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.85"/>',
  "waiting-child":
    '<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.25" opacity="0.72"/>',
  idle: '<circle cx="8" cy="8" r="5.1" stroke="currentColor" stroke-width="1.4" opacity="0.62"/>',
  "taken-over":
    '<circle cx="8" cy="8" r="5.1" stroke="currentColor" stroke-width="1.4" opacity="0.75"/>',
  interrupted:
    '<path d="M5.6 4.2v7.6M10.4 4.2v7.6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  interrupting:
    '<rect x="4.3" y="4.3" width="7.4" height="7.4" rx="1.8" fill="currentColor"/>',
  stopping:
    '<rect x="4.3" y="4.3" width="7.4" height="7.4" rx="1.8" fill="currentColor"/>',
  error:
    '<path d="M8 3.2v5.4" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/><circle cx="8" cy="11.9" r="1.2" fill="currentColor"/>',
  deleting: '<circle cx="8" cy="8" r="3" fill="currentColor" opacity="0.55"/>',
  draft:
    '<circle cx="8" cy="8" r="4.8" stroke="currentColor" stroke-width="1.3" opacity="0.5"/>',
  unknown:
    '<circle cx="8" cy="8" r="4.8" stroke="currentColor" stroke-width="1.3" opacity="0.45"/>',
};

/** States whose ring/arc leaves the center open for the unread dot. */
export const STATUS_RING_STATES = new Set([
  "running",
  "working",
  "waiting",
  "waiting-child",
  "idle",
  "taken-over",
]);

export const statusMarkSvg = (state: string): string =>
  `<svg class="state-glyph" viewBox="0 0 16 16" fill="none" aria-hidden="true">${STATUS_GLYPHS[state] ?? STATUS_GLYPHS.unknown}</svg>`;

export const STATUS_DOT_SVG =
  '<svg class="state-dot" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="2.45" fill="currentColor"/></svg>';
