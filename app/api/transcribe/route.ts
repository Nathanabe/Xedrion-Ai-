import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = 25 * 1024 * 1024; // 25 MB, matches the Groq upload limit
const GROQ_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
const MODEL = "whisper-large-v3-turbo";

// Rate limiting (per client IP, best effort, in memory)
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_PER_MINUTE = 10;
const MAX_PER_HOUR = 60;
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
      return NextResponse.json({ error: "Voice transcription is not configured." }, { status: 503 });
    }

    let file: File | null = null;
    try {
      const form = await request.formData();
      const entry = form.get("audio");
      file = entry instanceof File ? entry : null;
    } catch {
      return NextResponse.json({ error: "Invalid upload." }, { status: 400 });
    }

    if (!file || file.size === 0) {
      return NextResponse.json({ error: "No audio received." }, { status: 400 });
    }
    if (file.size > MAX_BYTES) {
      return NextResponse.json({ error: "Audio file is too large (25 MB maximum)." }, { status: 413 });
    }

    const upstream = new FormData();
    upstream.append("file", file, file.name || "audio.webm");
    upstream.append("model", MODEL);
    upstream.append("response_format", "json");

    const response = await fetch(GROQ_URL, {
      method: "POST",
      headers: { Authorization: "Bearer " + apiKey },
      body: upstream,
      signal: AbortSignal.timeout(120000),
    });

    if (!response.ok) {
      console.error("Groq transcription failed with status", response.status);
      if (response.status === 413) {
        return NextResponse.json(
          { error: "This audio file is too large for the transcription service. Try a shorter or smaller file." },
          { status: 413 },
        );
      }
      return NextResponse.json(
        { error: "Transcription failed. Please try again." },
        { status: response.status === 429 ? 429 : 502 },
      );
    }

    const data = (await response.json()) as { text?: unknown };
    const text = typeof data.text === "string" ? data.text.trim() : "";
    if (!text) {
      return NextResponse.json({ error: "No speech was detected." }, { status: 422 });
    }
    return NextResponse.json({ text });
  } catch (error) {
    console.error("Xedrion transcribe error:", error);
    return NextResponse.json({ error: "Transcription failed. Please try again." }, { status: 500 });
  }
}