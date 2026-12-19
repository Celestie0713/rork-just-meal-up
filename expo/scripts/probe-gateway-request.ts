/**
 * One-off diagnostic: prints the URL and JSON body the AI SDK actually sends
 * to the gateway (never headers — they carry the secret), then fails on a
 * fake 500. This is what the /places-ai server proxy must translate when
 * routing to the free Gemini API instead.
 */
import { createGateway, generateObject } from 'ai';
import { z } from 'zod';

const seen: { url: string; body: string }[] = [];
const spyFetch = async (url: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
  seen.push({ url: String(url), body: typeof init?.body === 'string' ? init.body : '' });
  return new Response(JSON.stringify({ error: { message: 'probe-stop' } }), { status: 500 });
};

const gateway = createGateway({
  baseURL: `${process.env['EXPO_PUBLIC_TOOLKIT_URL'] ?? 'https://toolkit.rork.com'}/v2/vercel/v3/ai`,
  fetch: spyFetch,
  apiKey: 'probe-placeholder', // auth is resolved before fetch; the proxy replaces it
});

const schema = z.object({ answer: z.string() });
try {
  await generateObject({
    model: gateway('google/gemini-3.5-flash-lite'),
    maxOutputTokens: 100,
    messages: [{ role: 'user', content: 'Say hi.' }],
    schema,
  });
} catch (e) {
  console.error('PROBE ERROR:', e instanceof Error ? e.message : e);
}
console.log(JSON.stringify(seen, null, 2));
