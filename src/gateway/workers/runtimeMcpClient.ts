export async function requestRuntimeMcp<T = unknown>(connection: { url: string; token: string }, message: unknown, signal?: AbortSignal) {
  const response = await fetch(connection.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${connection.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream"
    },
    body: JSON.stringify(message),
    signal
  });
  if (response.status === 202) return undefined;
  if (!response.ok) throw new Error(`InkVoice MCP returned HTTP ${response.status}.`);
  return response.json() as Promise<T>;
}
