// A stand-in for an AI agent turn: a Web-standard handler that streams
// Server-Sent Events. Deploy this same function to your serverless platform
// and to your home server; only the adapter around it changes.
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type, apikey',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

export function fakeAgent({ where, stepMs = 300 }: { where: string; stepMs?: number }) {
  return async (req: Request): Promise<Response> => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (req.method !== 'POST') return new Response('POST only', { status: 405, headers: CORS });
    const { message = '' } = await req.json().catch(() => ({})) as { message?: string };
    const steps = [
      { type: 'thinking', text: `reading "${message}"` },
      { type: 'tool', name: 'search_notes', args: { query: message } },
      { type: 'answer', text: `done on ${where}` },
    ];
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const step of steps) {
          if (req.signal.aborted) return;
          await new Promise(ok => setTimeout(ok, stepMs));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ ...step, where })}\n\n`));
        }
        controller.close();
      },
    });
    return new Response(stream, { headers: { ...CORS, 'Content-Type': 'text/event-stream; charset=utf-8' } });
  };
}

/** Read an SSE response into its `data:` events. */
export async function readEvents(response: Response): Promise<Record<string, unknown>[]> {
  const text = await response.text();
  return text.split('\n\n')
    .map(block => block.split('\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6)).join('\n'))
    .filter(Boolean)
    .map(data => JSON.parse(data));
}
