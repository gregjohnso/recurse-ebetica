const lastLength = new WeakMap<HTMLTextAreaElement, number>();

/** Grow a composer field up to its scrollable height limit without collapsing
 * on unchanged-height keystrokes (which causes text/caret jitter in iOS WebKit). */
export function resizeTextarea(field: HTMLTextAreaElement): void {
  const prevLen = lastLength.get(field) ?? -1;
  const len = field.value.length;
  lastLength.set(field, len);

  const current = parseFloat(field.style.height) || 0;
  if (!len) {
    if (field.style.height) field.style.height = "";
    return;
  }
  if (current > 0 && len >= prevLen) {
    const next = Math.min(field.scrollHeight, 180);
    if (next > current) field.style.height = next + "px";
    return;
  }
  const scrollTop = field.scrollTop;
  field.style.height = "auto";
  field.style.height = Math.min(field.scrollHeight, 180) + "px";
  if (field.scrollTop !== scrollTop) field.scrollTop = scrollTop;
}
