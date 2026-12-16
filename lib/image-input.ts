export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const BASE64_MARKER = ";base64,";
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export type ImageInput = {
  mimeType: string;
  data: string; // base64 only, no "data:" prefix
};

export type ImageValidationResult =
  | { ok: true; images: ImageInput[] }
  | { ok: false; error: string };

function parseDataUrl(value: unknown): ImageInput | null {
  if (typeof value !== "string" || !value.startsWith("data:")) return null;

  const markerIndex = value.indexOf(BASE64_MARKER);
  if (markerIndex === -1) return null;

  const mimeType = value.slice(5, markerIndex).toLowerCase();
  const data = value.slice(markerIndex + BASE64_MARKER.length);

  if (!ALLOWED_TYPES.includes(mimeType)) return null;
  if (!data || data.length % 4 !== 0 || !BASE64_PATTERN.test(data)) return null;

  return { mimeType, data };
}

function base64ByteLength(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

export function validateImageInputs(raw: unknown): ImageValidationResult {
  if (raw === undefined || raw === null) return { ok: true, images: [] };

  if (!Array.isArray(raw)) {
    return { ok: false, error: "images must be an array of data URLs." };
  }
  if (raw.length > MAX_IMAGES) {
    return { ok: false, error: `You can attach up to ${MAX_IMAGES} images.` };
  }

  const images: ImageInput[] = [];
  for (const item of raw) {
    const parsed = parseDataUrl(item);
    if (!parsed) {
      return {
        ok: false,
        error: "Each image must be a base64 JPEG, PNG, WebP or GIF data URL.",
      };
    }
    if (base64ByteLength(parsed.data) > MAX_IMAGE_BYTES) {
      return {
        ok: false,
        error: `Each image must be ${MAX_IMAGE_BYTES / (1024 * 1024)} MB or smaller.`,
      };
    }
    images.push(parsed);
  }

  return { ok: true, images };
}

export function toOpenAiContentParts(text: string, images: ImageInput[]) {
  return [
    { type: "text" as const, text },
    ...images.map((image) => ({
      type: "image_url" as const,
      image_url: { url: `data:${image.mimeType};base64,${image.data}` },
    })),
  ];
}