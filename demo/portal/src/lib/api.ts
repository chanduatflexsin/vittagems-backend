export const API_URL: string = (import.meta.env.VITE_API_URL as string) || 'http://localhost:5001/api/v1';
export const EXPLORER: string = (import.meta.env.VITE_EXPLORER as string) || 'https://sepolia.etherscan.io';

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface LogEntry {
  id: number;
  at: string;
  method: string;
  path: string;
  status: number | 'NET';
  ms: number;
  auth: string;
  request?: unknown;
  response?: unknown;
}

let seq = 0;
let entries: LogEntry[] = [];
const listeners = new Set<() => void>();
export const getLog = () => entries;
export const clearLog = () => { entries = []; listeners.forEach((l) => l()); };
export const subscribeLog = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

function record(e: Omit<LogEntry, 'id' | 'at'>, quiet: boolean) {
  if (quiet) return;
  entries = [{ ...e, id: ++seq, at: new Date().toISOString() }, ...entries].slice(0, 200);
  listeners.forEach((l) => l());
}

export interface ReqOpts {
  body?: unknown;
  token?: string | null;
  idem?: string;
  /** Polling calls are not shown in the API call log. */
  quiet?: boolean;
  rawBody?: Blob;
  headers?: Record<string, string>;
}

export async function api<T = any>(method: string, path: string, o: ReqOpts = {}): Promise<T> {
  const headers: Record<string, string> = { ...(o.headers || {}) };
  if (!o.rawBody) headers['Content-Type'] = 'application/json';
  if (o.token) headers.Authorization = `Bearer ${o.token}`;
  if (o.idem) headers['Idempotency-Key'] = o.idem;
  const t0 = performance.now();
  const auth = o.token ? 'wallet session' : 'public';
  let res: Response;
  try {
    res = await fetch(API_URL + path, {
      method,
      headers,
      body: o.rawBody ?? (o.body !== undefined ? JSON.stringify(o.body) : undefined),
    });
  } catch {
    record({ method, path, status: 'NET', ms: performance.now() - t0, auth, request: o.body, response: { error: 'network error' } }, !!o.quiet);
    throw new ApiError(`Cannot reach the Settlement API at ${API_URL}. Is the backend running?`, 0, 'NETWORK');
  }
  const json: any = await res.json().catch(() => ({}));
  const reqShown = o.rawBody ? { file: (o.rawBody as File).name, bytes: o.rawBody.size, type: o.rawBody.type } : o.body;
  record({ method, path, status: res.status, ms: performance.now() - t0, auth, request: reqShown, response: json }, !!o.quiet);
  if (!res.ok) throw new ApiError(json?.error?.message || json?.message || `HTTP ${res.status}`, res.status, json?.error?.code || 'ERROR');
  return json.data as T;
}

const EXT_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', pdf: 'application/pdf',
  txt: 'text/plain', csv: 'text/csv', doc: 'application/msword', xls: 'application/vnd.ms-excel',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
export const ACCEPT = Object.keys(EXT_MIME).map((e) => `.${e}`).join(',');
export const MAX_UPLOAD_MB = 10;

/** Upload a proof document as the raw request body (what the API expects: no multipart). */
export async function uploadDoc(path: string, file: File, token: string) {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  const type = file.type && file.type !== 'application/octet-stream' ? file.type : EXT_MIME[ext];
  if (!type) throw new ApiError(`Unsupported file type ".${ext}". Use an image, PDF, text/CSV, Word or Excel file.`, 400, 'UNSUPPORTED_TYPE');
  if (file.size > MAX_UPLOAD_MB * 1024 * 1024) throw new ApiError(`File is larger than ${MAX_UPLOAD_MB} MB.`, 413, 'FILE_TOO_LARGE');
  if (file.size === 0) throw new ApiError('The selected file is empty.', 400, 'EMPTY_FILE');
  // The name travels in a header, which only allows ASCII: send it URI-encoded.
  return api('POST', path, { token, rawBody: file, headers: { 'Content-Type': type, 'X-File-Name': encodeURIComponent(file.name) } });
}

/** Fetch a protected document as a blob URL for viewing. */
export async function fetchDocUrl(path: string, token: string): Promise<string> {
  const res = await fetch(API_URL + path, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new ApiError(`Could not open document (HTTP ${res.status})`, res.status, 'DOC');
  return URL.createObjectURL(await res.blob());
}

export const healthUrl = () => new URL(API_URL).origin + '/health';
