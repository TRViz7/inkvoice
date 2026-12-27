type LoggableRequest = {
  method: string;
  url: string;
  headers: { host?: string };
  ip?: string;
  socket?: { remotePort?: number };
};

const SENSITIVE_QUERY_KEY = /(?:token|api[-_]?key|secret|password|authorization)/i;

export function redactSensitiveQueryParameters(url: string) {
  const queryIndex = url.indexOf("?");
  if (queryIndex < 0) return url;
  const fragmentIndex = url.indexOf("#", queryIndex);
  const queryEnd = fragmentIndex < 0 ? url.length : fragmentIndex;
  const query = url.slice(queryIndex + 1, queryEnd);
  const params = new URLSearchParams(query);
  let changed = false;
  for (const key of Array.from(params.keys())) {
    if (!SENSITIVE_QUERY_KEY.test(key)) continue;
    params.set(key, "[REDACTED]");
    changed = true;
  }
  if (!changed) return url;
  const fragment = fragmentIndex < 0 ? "" : url.slice(fragmentIndex);
  return `${url.slice(0, queryIndex)}?${params.toString()}${fragment}`;
}

export function serializeRequestForLog(request: LoggableRequest) {
  return {
    method: request.method,
    url: redactSensitiveQueryParameters(request.url),
    host: request.headers.host,
    remoteAddress: request.ip,
    remotePort: request.socket?.remotePort
  };
}
