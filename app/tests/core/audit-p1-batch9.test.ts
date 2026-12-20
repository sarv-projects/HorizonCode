import { describe, expect, test } from "bun:test";
import { createVertexProvider } from "../../src/core/providers/vertex";
import { streamOpenAiCompatible } from "../../src/core/providers/openai";
import type { ProviderEvent } from "../../src/contracts";

function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(f));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("Audit P1 Batch 9: live provider wiring (Vertex regional-404 -> global, OpenAI in-band SSE error)", () => {
  test("Vertex provider retries on global endpoint when regional endpoint returns 404 Publisher Model not found", async () => {
    const requestedUrls: string[] = [];
    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes("/locations/us-central1/")) {
        return new Response(JSON.stringify({ error: { code: 404, message: "Publisher Model not found" } }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      return sseResponse([
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "hello from global" }] }, finishReason: "STOP" }] })}\n\n`,
      ]);
    };

    const provider = createVertexProvider({
      project: "demo-project",
      location: "us-central1",
      accessToken: "test-token",
      fetch: mockFetch as typeof fetch,
      retry: { maxAttempts: 1 },
    });

    const events: ProviderEvent[] = [];
    for await (const ev of provider.stream({
      model: "gemini-2.5-pro",
      messages: [{ role: "user", content: "hi" }],
    })) {
      events.push(ev);
    }

    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls[0]).toContain("/locations/us-central1/");
    expect(requestedUrls[1]).toContain("/locations/global/");
    expect(events.some((e) => e.type === "text" && e.text === "hello from global")).toBe(true);
  });

  test("OpenAI-compatible stream catches HTTP-200 in-band { type: 'error' } SSE frames", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      sseResponse([
        `data: ${JSON.stringify({ type: "error", code: "previous_response_not_found", message: "Response state expired" })}\n\n`,
      ])) as unknown as typeof fetch;

    try {
      const events: ProviderEvent[] = [];
      for await (const ev of streamOpenAiCompatible(
        {
          name: "openai",
          baseUrl: ["https", "api.example.invalid"].join("://"),
          authorization: "Bearer test-key",
          retry: { maxAttempts: 1 },
        },
        {
          model: "gpt-4o",
          messages: [{ role: "user", content: "hi" }],
        },
      )) {
        events.push(ev);
      }

      const errEv = events.find((e) => e.type === "error");
      expect(errEv).toBeDefined();
      if (errEv && errEv.type === "error") {
        expect(errEv.message).toContain("Response state expired");
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
