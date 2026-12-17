import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const GROQ_SPEECH_URL = "https://api.groq.com/openai/v1/audio/speech";
const MODEL = "canopylabs/orpheus-v1-english";
const VOICE = "hannah"; // English voices: autumn, diana, hannah, austin, daniel, troy
const MAX_CHARS = 200; // Groq limit for one Orpheus request

// Rate limiting (per client IP, best effort, in memory).
// A long answer is spoken in many short pieces, so these limits are higher than the transcribe route.
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_PER_MINUTE = 40;
const MAX_PER_HOUR = 300;
const MAX_TRACKED_IPS = 5000;

const hits = new Map<string, number[]>();

function getClientIp(request: NextRequest): string {
  const cf = request.headers.get("cf-connecting-ip");
  if (cf) return cf.trim();
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  return "unknown";
}

function checkRateLimit(key: string): { allowed: boolean; retryAfterSeconds: number } {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < HOUR_MS);
  const inLastMinute = recent.filter((t) => now - t < MINUTE_MS);

  if (inLastMinute.length >= MAX_PER_MINUTE) {
    hits.set(key, recent);
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((inLastMinute[0] + MINUTE_MS - now) / 1000)),
    };
  }
  if (recent.length >= MAX_PER_HOUR) {
    hits.set(key, recent);
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((recent[0] + HOUR_MS - now) / 1000)),
    };
  }

  recent.push(now);
  hits.set(key, recent);

  if (hits.size > MAX_TRACKED_IPS) {
    for (const [ip, times] of hits) {
      if (times.length === 0 || times[times.length - 1] < now - HOUR_MS) {
        hits.delete(ip);
      }
    }
  }

  return { allowed: true, retryAfterSeconds: 0 };
}

export async function POST(request: NextRequest) {
  try {
    const limit = checkRateLimit(getClientIp(request));
    if (!limit.allowed) {
      return NextResponse.json(
        { error: "Too many voice requests. Please wait a moment and try again." },
        { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } },
      );
    }

    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) {
      return NextResponse.json({ error: "Spoken answers are not configured." }, { status: 503 });
    }

    let rawText = "";
    try {
      const body = (await request.json()) as { text?: unknown };
      rawText = typeof body.text === "string" ? body.text : "";
    } catch {
      return NextResponse.json({ error: "Invalid request." }, { status: 400 });
    }

    // Square brackets are vocal directions in Orpheus (for example [cheerful]), so remove them from answer text.
    const text = rawText.replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim();
    if (!text) {
      return NextResponse.json({ error: "No text to speak." }, { status: 400 });
    }
    if (text.length > MAX_CHARS) {
      return NextResponse.json({ error: "Text is too long (200 characters maximum per request)." }, { status: 413 });
    }

    const response = await fetch(GROQ_SPEECH_URL, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: MODEL, input: text, voice: VOICE, response_format: "wav" }),
      signal: AbortSignal.timeout(30000),
    });

    if (!response.ok) {
      console.error("Groq speech failed with status", response.status);
      return NextResponse.json(
        { error: "Spoken answer failed. Please try again." },
        { status: response.status === 429 ? 429 : 502 },
      );
    }

    const audio = await response.arrayBuffer();
    if (audio.byteLength === 0) {
      return NextResponse.json({ error: "Spoken answer failed. Please try again." }, { status: 502 });
    }
    return new NextResponse(audio, {
      status: 200,
      headers: { "Content-Type": "audio/wav", "Cache-Control": "no-store" },
    });
  } catch (error) {
    console.error("Xedrion speak error:", error);
    return NextResponse.json({ error: "Spoken answer failed. Please try again." }, { status: 500 });
  }
}