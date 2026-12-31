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
export const PRIVATE_ICON = outline(
  '<path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-6.5 0-10-7-10-7a18.4 18.4 0 0 1 5.06-5.94M9.9 4.24A10.94 10.94 0 0 1 12 5c6.5 0 10 7 10 7a18.5 18.5 0 0 1-2.16 3.19M14.12 14.12a3 3 0 1 1-4.24-4.24M3 3l18 18"/>',
);
export const PUBLIC_ICON = outline(
  '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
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
export const SETTINGS_ICON = `<svg width="17" height="17" viewBox="0 0 64 64" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M29.930 61.033C28.245 60.879 26.111 60.468 24.618 60.012C21.292 58.995 18.098 57.337 15.295 55.172C12.809 53.251 11.028 51.447 9.175 48.970C6.283 45.105 4.534 41.161 3.863 36.997C3.604 35.386 3.517 34.232 3.515 32.409C3.514 30.072 3.675 28.518 4.139 26.421C5.184 21.691 7.266 17.452 10.442 13.587C11.201 12.663 12.681 11.137 13.628 10.303C14.482 9.551 16.192 8.228 16.895 7.776C19.981 5.792 22.926 4.532 26.280 3.759C28.086 3.342 29.534 3.175 31.428 3.165C32.686 3.158 33.406 3.216 34.778 3.437C35.825 3.605 37.201 3.662 37.864 3.565C38.108 3.529 38.642 3.418 39.049 3.317C40.253 3.019 40.670 2.954 41.561 2.924C42.514 2.893 43.041 2.965 43.861 3.238C44.450 3.434 44.839 3.629 45.409 4.012C45.830 4.296 46.017 4.442 47.036 5.282C47.612 5.757 48.594 6.413 49.269 6.774C51.472 7.949 52.047 8.396 52.430 9.233C52.649 9.711 52.683 10.364 52.514 10.816C52.262 11.487 51.687 11.898 50.938 11.940C50.595 11.960 50.379 11.930 49.705 11.769C47.999 11.363 46.875 11.266 45.768 11.430C44.791 11.574 43.867 11.912 43.452 12.277C43.196 12.501 43.186 12.704 43.409 13.139C43.884 14.065 45.184 15.118 47.184 16.196C47.835 16.547 47.865 16.581 47.736 16.800C47.488 17.220 46.953 17.415 46.055 17.412C44.238 17.407 41.809 16.492 39.463 14.930C38.855 14.524 38.299 14.107 37.420 13.397C36.043 12.284 35.533 11.974 34.644 11.708C32.867 11.176 29.645 11.555 26.759 12.636C21.844 14.477 17.687 17.997 15.094 22.514C14.090 24.264 13.362 26.029 12.854 27.941C12.217 30.340 12.081 33.076 12.476 35.568C13.799 43.919 20.680 51.130 28.849 52.725C30.317 53.012 30.795 53.053 32.626 53.053C34.377 53.053 34.864 53.014 36.086 52.777C42.673 51.502 48.652 46.864 51.775 40.607C52.298 39.561 52.592 38.847 52.972 37.705C53.506 36.103 53.744 35.047 54.019 33.062C54.159 32.051 54.159 29.144 54.017 28.050C53.624 24.997 52.766 22.389 51.309 19.815C50.412 18.230 49.446 16.951 48.211 15.716C47.133 14.637 45.956 13.717 44.622 12.911C44.050 12.565 44.235 12.419 45.142 12.500C48.671 12.814 52.501 15.428 55.682 19.694C57.650 22.335 59.190 25.614 59.886 28.650C60.080 29.495 60.275 30.592 60.391 31.482C60.530 32.553 60.530 35.423 60.392 36.413C60.015 39.103 59.455 41.074 58.413 43.375C55.578 49.637 50.504 54.924 44.312 58.066C41.330 59.579 38.412 60.476 34.996 60.929C34.296 61.022 33.766 61.048 32.300 61.064C31.296 61.075 30.229 61.061 29.930 61.033Z"/></svg>`;
export const MESSAGE_ICON = `<svg class="message-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v12H8l-4 3V5z"/><path d="M8 9h8M8 13h5"/></svg>`;
export const SCROLL_DOWN_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M12 5v14M6 13l6 6 6-6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
export const ATTACH_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M21 12.5l-8.5 8.5a5 5 0 01-7-7L14 5.5a3.5 3.5 0 015 5l-8.5 8.5a2 2 0 01-3-3L15 8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
export const VOICE_ICON = `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3M9 21h6"/></svg>`;
export const VOICE_MUTE_ICON = `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-.4 1.5"/><path d="M5 11a7 7 0 0 0 11.3 5.5"/><path d="M12 18v3M9 21h6M3 3l18 18"/></svg>`;
export const SEND_ICON = `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M12 19.5v-15M5.25 11.25 12 4.5l6.75 6.75" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
export const PLAY_ICON = `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg>`;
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
