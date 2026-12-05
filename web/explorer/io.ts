// Working-folder paths and reads shared by the browser, viewer and file tabs.
import { backendFor } from "../backends/index.js";
export { endpoint } from "../working-folder-url.js";

export function absolutePath(root: string, path: string): string {
  return `${root.replace(/\/$/, "")}/${path}`;
}

const READ_FAILED = "Could not load files; try again.";
const RETRY_MS = 1000;

// A restart or proxy page can answer with non-JSON; retry once, then show a
// plain message instead of the browser's parser error.
async function readJson<T>(cid: string, url: string, signal: AbortSignal) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await backendFor(cid).apiJson<T>(url, { signal });
    } catch (error) {
      if (signal.aborted) throw error;
      if (attempt > 0) throw new Error(READ_FAILED);
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      signal.throwIfAborted();
    }
  }
}

export async function read<T>(
  cid: string,
  url: string,
  signal: AbortSignal,
): Promise<T> {
  const { response, data } = await readJson<T>(cid, url, signal);
  if (!response.ok)
    throw new Error(
      String((data as { detail?: string } | null)?.detail || READ_FAILED),
    );
  return data;
}
