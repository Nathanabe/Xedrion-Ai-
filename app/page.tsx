"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import XedrionAuthDialog from "@/components/XedrionAuthDialog";
import CareersChatCards from "@/components/CareersCards";
import CareersPluginCard from "@/components/CareersPluginCard";
import type { CareersCards } from "@/lib/careers-types";
import * as XLSX from "xlsx";
import { extractText } from "unpdf";

async function chatFetch(path: string, method = "GET", body?: unknown) {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((payload as { error?: string }).error || "Request failed.");
  return payload as Record<string, unknown>;
}

type Source = { title: string; url: string; snippet?: string; datePublished?: string };
// type SearchResult = { answer: string; sources: Source[]; cached?: boolean; message?: string };
type SearchResult = { answer: string; sources: Source[]; cached?: boolean; message?: string; careers?: CareersCards };
// type ChatMessage = { role: "user" | "assistant"; content: string; sources?: Source[]; imageUrl?: string; downloadUrl?: string; downloadName?: string; responseMode?: ResponseMode; feedbackStatus?: "helpful" | "needs_work" | "saving" };
type ChatMessage = { role: "user" | "assistant"; content: string; sources?: Source[]; imageUrl?: string; downloadUrl?: string; downloadName?: string; responseMode?: ResponseMode; feedbackStatus?: "helpful" | "needs_work" | "saving"; careers?: CareersCards };
type ChatItem = { id: string; title: string; updated_at?: string };
type PluginTool = { name: string; description?: string; inputSchema?: Record<string, unknown> };
type PluginConnection = { id: string; name: string; server_url: string; description: string; status: "pending" | "connected" | "error" | "disabled"; tools: PluginTool[]; server_info?: Record<string, unknown>; last_error?: string | null };
type ProviderItem = Record<string, unknown>;
type ProviderReadiness = { ready: boolean; missing: string[] };

// Plugin marketplace helpers.
const PLUGIN_STATUS_LABELS: Record<PluginConnection["status"], string> = { connected: "active", disabled: "disabled", pending: "connecting", error: "needs attention" };

/** Builds a starter JSON object from an MCP tool's input schema, e.g. {"query": ""}. */
function argumentTemplate(tool: PluginTool): string {
  const properties = tool.inputSchema && typeof tool.inputSchema.properties === "object" && tool.inputSchema.properties
    ? tool.inputSchema.properties as Record<string, { type?: string | string[]; default?: unknown }>
    : {};
  const template: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(properties).slice(0, 30)) {
    if (spec && spec.default !== undefined) { template[name] = spec.default; continue; }
    const type = Array.isArray(spec?.type) ? spec.type[0] : spec?.type;
    template[name] = type === "number" || type === "integer" ? 0 : type === "boolean" ? false : type === "array" ? [] : type === "object" ? {} : "";
  }
  return JSON.stringify(template, null, 2);
}

/** Shows an MCP tool result as plain text when the tool returned text, otherwise as formatted JSON. */
function readableToolResult(result: unknown): { text: string; isError: boolean } {
  const value = result && typeof result === "object" ? result as { content?: unknown; isError?: unknown } : {};
  const isError = value.isError === true;
  if (Array.isArray(value.content) && value.content.length) {
    const parts = value.content.map((item) => {
      const entry = item && typeof item === "object" ? item as Record<string, unknown> : {};
      if (entry.type === "text" && typeof entry.text === "string") return entry.text;
      if (entry.type === "image") return "[Image returned by the tool]";
      if (entry.type === "resource" || entry.type === "resource_link") return "[File or resource returned by the tool]";
      return JSON.stringify(entry, null, 2);
    });
    return { text: parts.join("\n\n"), isError };
  }
  return { text: JSON.stringify(result ?? {}, null, 2), isError };
}
type ToolMode = "search" | "image" | "video" | "file";
type FileFormat = "pdf" | "xlsx" | "docx" | "pptx" | "csv" | "txt" | "md" | "json";
type ResponseMode = "normal" | "essay" | "article" | "report" | "business_proposal" | "professional_letter" | "code";

const quickGreeting = /^(hi|hello|hey|good morning|good afternoon|good evening|how are you)[!.?\s]*$/i;

// Picture input: photos are resized in the browser and sent to /api/search as JPEG data URLs.
const MAX_IMAGE_EDGE = 1600;
const MAX_IMAGE_DATA_URL_CHARS = 5_300_000;

async function prepareImageDataUrl(file: File): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("This image could not be read. Try a JPEG or PNG photo."));
      element.src = objectUrl;
    });
    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(image.naturalWidth, image.naturalHeight));
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This browser could not process the image.");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
    if (dataUrl.length > MAX_IMAGE_DATA_URL_CHARS) throw new Error("This image is too large. Please try a smaller one.");
    return dataUrl;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function isFileGenerationIntent(prompt: string) {
  const text = prompt.trim().toLowerCase();
  const fileType = /\b(cv|resume|résumé|pdf|word|docx|excel|xlsx|spreadsheet|powerpoint|pptx|csv|markdown|txt|json|document|file|budget spreadsheet)\b/i;
  const requestStart = /^(?:please\s+)?(?:can you|could you|would you|please|create|generate|make|draft|write|produce|export|convert|turn|save|build)\b/i;
  const directAction = /\b(create|generate|make|draft|write|produce|export|convert|turn|save|build)\b.{0,70}\b(pdf|word|docx|excel|xlsx|spreadsheet|powerpoint|pptx|csv|markdown|txt|json|document|file)\b/i;
  const reverseAction = /\b(pdf|word|docx|excel|xlsx|spreadsheet|powerpoint|pptx|csv|markdown|txt|json|document|file)\b.{0,50}\b(for me|download|export|generate|create|make|convert|save)\b/i;
  return fileType.test(text) && (requestStart.test(text) || directAction.test(text) || reverseAction.test(text));
}


function cleanAnswerText(content: string) {
  return content
    .replace(/\r\n?/g, "\n")
    .replace(/^\s*\x60{3}[^\n]*$/gm, "")
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s{0,3}[-*+]\s+/gm, "")
    .replace(/^\s*[-*_]{3,}\s*$/gm, "")
    .replace(/^\s*\/{2,}\s*$/gm, "")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/__(.*?)__/g, "$1")
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "$1")
    .replace(/(?<!_)_([^_\n]+)_(?!_)/g, "$1")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/\x60([^\x60\n]+)\x60/g, "$1")
    .replace(/\[(\d{1,2})\]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Spoken answers: the provider voice (/api/speak) takes at most 200 characters per request.
const PROVIDER_VOICE_CHUNK_CHARS = 190;
const PROVIDER_VOICE_MAX_CHUNKS = 20;
// Tiny silent clip. Playing it inside the tap unlocks the audio player on phones, so later pieces can play.
const SILENT_WAV = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=";

// Voices offered in the dropdown next to each Listen button (must match the list in app/api/speak/route.ts).
const VOICE_OPTIONS: { id: string; label: string }[] = [
  { id: "hannah", label: "Hannah" },
  { id: "autumn", label: "Autumn" },
  { id: "diana", label: "Diana" },
  { id: "austin", label: "Austin" },
  { id: "daniel", label: "Daniel" },
  { id: "troy", label: "Troy" },
];
const DEFAULT_VOICE_ID = "hannah";

/** Splits text into pieces of at most `max` characters, breaking at sentence ends and then at spaces. */
function splitForSpeech(text: string, max: number): string[] {
  const sentences = text.match(/[^.!?\n]+[.!?]*/g) || [text];
  const pieces: string[] = [];
  for (const raw of sentences) {
    let sentence = raw.trim();
    while (sentence.length > max) {
      let cut = sentence.lastIndexOf(" ", max);
      if (cut < max / 2) cut = max;
      pieces.push(sentence.slice(0, cut).trim());
      sentence = sentence.slice(cut).trim();
    }
    if (sentence) pieces.push(sentence);
  }
  const chunks: string[] = [];
  let current = "";
  for (const piece of pieces) {
    if (current && (current + " " + piece).length > max) { chunks.push(current); current = piece; }
    else current = current ? current + " " + piece : piece;
  }
  if (current) chunks.push(current);
  return chunks;
}

/** Plays one audio URL and resolves true when it finishes, false if it cannot play. */
function playAudioUrl(player: HTMLAudioElement, url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (ok: boolean) => { player.onended = null; player.onerror = null; resolve(ok); };
    player.onended = () => finish(true);
    player.onerror = () => finish(false);
    player.src = url;
    player.play().catch(() => finish(false));
  });
}

function renderAnswer(content: string, documentMode = false, onCopy?: () => void, preserveFormatting = false) {
  const cleanText = preserveFormatting ? content.replace(/^`{3}[^\n]*\n?/, "").replace(/\n?`{3}$/, "") : cleanAnswerText(content);
  if (preserveFormatting) return <pre className="code-answer">{cleanText}</pre>;
  const paragraphs = cleanText.split(/\n\s*\n/).map((part) => part.replace(/\n/g, " ").trim()).filter(Boolean);
  if (documentMode && paragraphs.length > 1) {
    const title = paragraphs[0].replace(/^[“"']|[”"']$/g, "");
    return (
      <article className="document-frame">
        <header className="document-frame-header">
          <span className="document-type-label">DOCUMENT</span>
          <h2>{title}</h2>
          <button type="button" className="document-copy-button" onClick={onCopy}>Copy full document</button>
        </header>
        <div className="document-frame-body">
          {paragraphs.slice(1).map((paragraph, index) => (
            <p className="document-paragraph" key={"document-paragraph-" + index}>{paragraph}</p>
          ))}
        </div>
      </article>
    );
  }
  return (
    <div className="answer-rich-text">
      {paragraphs.map((paragraph, index) => (
        <p className="answer-paragraph" key={"answer-paragraph-" + index}>{paragraph}</p>
      ))}
    </div>
  );
}
export default function Home() {
  const [query, setQuery] = useState("");
  const [promptCount, setPromptCount] = useState(0);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [showVideoGate, setShowVideoGate] = useState(false);
  const [gateCountdown, setGateCountdown] = useState(30);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [userMenuExpanded, setUserMenuExpanded] = useState(false);
  const [topActionsOpen, setTopActionsOpen] = useState(false);
  const [chatMenuOpenId, setChatMenuOpenId] = useState<string | null>(null);
  const [pinnedChatIds, setPinnedChatIds] = useState<string[]>([]);
  const [actionNotice, setActionNotice] = useState("");
  const [attachmentMenuOpen, setAttachmentMenuOpen] = useState(false);
  const [attachment, setAttachment] = useState<File | null>(null);
  const [attachmentPreview, setAttachmentPreview] = useState("");
  const cameraInput = useRef<HTMLInputElement>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [activeView, setActiveView] = useState("Search");
  const [plugins, setPlugins] = useState<PluginConnection[]>([]);
  const [pluginUrl, setPluginUrl] = useState("");
  const [pluginName, setPluginName] = useState("");
  const [pluginBusy, setPluginBusy] = useState(false);
  const [pluginError, setPluginError] = useState("");
  const [pluginNotice, setPluginNotice] = useState("");
  const [selectedPluginId, setSelectedPluginId] = useState("");
  const [selectedPluginTool, setSelectedPluginTool] = useState("");
  const [pluginArguments, setPluginArguments] = useState("{}");
  const [pluginToolResult, setPluginToolResult] = useState("");
  const [githubConfigured, setGithubConfigured] = useState(false);
  const [githubConnected, setGithubConnected] = useState(false);
  const [githubAccount, setGithubAccount] = useState<{ login: string; avatarUrl?: string | null } | null>(null);
  const [githubRepos, setGithubRepos] = useState<Array<{ id: number; name: string; full_name: string; description?: string | null; private: boolean; html_url: string; language?: string | null; default_branch: string }>>([]);
  const [githubBusy, setGithubBusy] = useState(false);
  const [providerConnections, setProviderConnections] = useState<Record<string, { display_name: string; provider_user_id: string }>>({});
  const [providerReadiness, setProviderReadiness] = useState<{ google: ProviderReadiness; figma: ProviderReadiness }>({
    google: { ready: false, missing: [] },
    figma: { ready: false, missing: [] },
  });
  const [providerBusy, setProviderBusy] = useState(false);
  const [providerError, setProviderError] = useState("");
  const [googleKind, setGoogleKind] = useState("drive");
  const [googleItems, setGoogleItems] = useState<ProviderItem[]>([]);
  const [figmaFileUrl, setFigmaFileUrl] = useState("");
  const [figmaFile, setFigmaFile] = useState<{ key: string; name: string; lastModified: string | null; editorType: string | null; url: string; pages: { id: string; name: string; childCount: number }[]; componentsCount: number; stylesCount: number } | null>(null);
  const [figmaLoading, setFigmaLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [chats, setChats] = useState<ChatItem[]>([]);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [accountEmail, setAccountEmail] = useState("");
  const [hasAccount, setHasAccount] = useState(false);
  const [authDialogOpen, setAuthDialogOpen] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState("");
  const [accountNotFoundNotice, setAccountNotFoundNotice] = useState(false);
  const [feedbackForIndex, setFeedbackForIndex] = useState<number | null>(null);
  const [feedbackReason, setFeedbackReason] = useState("incorrect");
  const [feedbackComment, setFeedbackComment] = useState("");
  const [toolMode, setToolMode] = useState<ToolMode>("search");
  const [responseMode, setResponseMode] = useState<ResponseMode>("normal");
  const [toolLoading, setToolLoading] = useState(false);
  const [toolError, setToolError] = useState("");
  const [generatedImage, setGeneratedImage] = useState("");
  const [generatedVideo, setGeneratedVideo] = useState("");
  const [fileFormat, setFileFormat] = useState<FileFormat>("pdf");
  const [fileTitle, setFileTitle] = useState("Xedrion document");
  const resultsEndRef = useRef<HTMLDivElement>(null);
  const mediaAbortRef = useRef<AbortController | null>(null);

  // Voice: recording, audio upload transcription, and spoken answers.
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [speakingIndex, setSpeakingIndex] = useState<number | null>(null);
  const audioInput = useRef<HTMLInputElement>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunks = useRef<Blob[]>([]);
  // Spoken answers: one shared audio player, and a counter that cancels an older reading when a new one starts or stops.
  const audioPlayerRef = useRef<HTMLAudioElement | null>(null);
  const speechRunRef = useRef(0);
  // Chosen voice for spoken answers, remembered in this browser.
  const [voiceId, setVoiceId] = useState(DEFAULT_VOICE_ID);
  const voiceIdRef = useRef(DEFAULT_VOICE_ID);
  // Hands-free mode: tap once to talk, tap again to send, the answer is spoken back, then it listens again.
  const [handsFree, setHandsFree] = useState(false);
  const [handsFreeStage, setHandsFreeStage] = useState<"idle" | "listening" | "transcribing" | "thinking" | "speaking">("idle");
  const handsFreeRef = useRef(false);
  const handsFreeRunRef = useRef(0);
  const handsFreeRecorderRef = useRef<MediaRecorder | null>(null);
  const handsFreeStreamRef = useRef<MediaStream | null>(null);
  const handsFreeChunksRef = useRef<Blob[]>([]);

  useEffect(() => {
    return () => {
      speechRunRef.current += 1;
      handsFreeRef.current = false;
      handsFreeRunRef.current += 1;
      try { handsFreeStreamRef.current?.getTracks().forEach((track) => track.stop()); } catch { /* stream may already be closed */ }
      try { audioPlayerRef.current?.pause(); } catch { /* audio may be unavailable */ }
      try { window.speechSynthesis?.cancel(); } catch { /* speech may be unavailable */ }
    };
  }, []);

  // Restore the saved voice choice.
  useEffect(() => {
    try {
      const saved = localStorage.getItem("xedrion-voice");
      if (saved && VOICE_OPTIONS.some((option) => option.id === saved)) { setVoiceId(saved); voiceIdRef.current = saved; }
    } catch { /* browser storage may be unavailable */ }
  }, []);

  function chooseVoice(id: string) {
    if (!VOICE_OPTIONS.some((option) => option.id === id)) return;
    setVoiceId(id);
    voiceIdRef.current = id;
    try { localStorage.setItem("xedrion-voice", id); } catch { /* browser storage may be unavailable */ }
  }

  useEffect(() => {
    try {
      setPinnedChatIds(JSON.parse(localStorage.getItem("xedrion-pinned-chats") || "[]"));
      setPromptCount(Number(localStorage.getItem("xedrion-prompt-count") || "0"));
      setBannerDismissed(localStorage.getItem("xedrion-ad-banner-dismissed") === "1");
    } catch { setPinnedChatIds([]); }
  }, []);

  useEffect(() => {
    if (!showVideoGate) return;
    const started = Date.now();
    setGateCountdown(30);
    const timer = window.setInterval(() => {
      const remaining = Math.max(0, 30 - Math.floor((Date.now() - started) / 1000));
      setGateCountdown(remaining);
      if (remaining <= 0) {
        window.clearInterval(timer);
        setShowVideoGate(false);
      }
    }, 250);
    return () => window.clearInterval(timer);
  }, [showVideoGate]);

  function dismissAdBanner() {
    setBannerDismissed(true);
    try { localStorage.setItem("xedrion-ad-banner-dismissed", "1"); } catch {}
  }

  function continueAfterAd() {
    setShowVideoGate(false);
  }

  useEffect(() => {
    try { localStorage.setItem("xedrion-pinned-chats", JSON.stringify(pinnedChatIds)); } catch { /* browser storage may be unavailable */ }
  }, [pinnedChatIds]);

  // Thumbnail for an attached picture, shown next to the file name before sending.
  useEffect(() => {
    if (!attachment || !attachment.type.startsWith("image/")) { setAttachmentPreview(""); return; }
    const url = URL.createObjectURL(attachment);
    setAttachmentPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [attachment]);

  const syncAccount = useCallback(async () => {
    try {
      const response = await fetch("/api/auth/session", {
        credentials: "same-origin",
        cache: "no-store",
      });
      const session = await response.json();
      if (!response.ok || session.authenticated !== true) {
        throw new Error("No authenticated Xedrion session.");
      }

      setHasAccount(true);
      setAccountEmail(
        session.displayName ||
        session.email ||
        // (session.xedruoId ? "Xedruo ID " + session.xedruoId : "Xedruo account"),
        "Xedrion account",
      );
      setActiveChatId(null);
      const [chatsResponse, pluginsResponse] = await Promise.all([
        fetch("/api/chats", { credentials: "same-origin", cache: "no-store" }),
        fetch("/api/plugins", { credentials: "same-origin", cache: "no-store" }),
      ]);
      const [chatsPayload, pluginsPayload] = await Promise.all([
        chatsResponse.json().catch(() => ({})),
        pluginsResponse.json().catch(() => ({})),
      ]);
      setChats(chatsResponse.ok && Array.isArray(chatsPayload.chats) ? chatsPayload.chats : []);
      setPlugins(pluginsResponse.ok && Array.isArray(pluginsPayload.plugins) ? pluginsPayload.plugins : []);
    } catch {
      setAccountEmail("");
      setHasAccount(false);
      setChats([]);
      setPlugins([]);
      setActiveChatId(null);
    }
  }, []);

  useEffect(() => {
    void syncAccount();
  }, [syncAccount]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("plugin") !== "github") return;
    setActiveView("Plug-in");
    void fetch("/api/chats", { credentials: "same-origin", cache: "no-store" }).then((response) => response.json()).then((payload) => setChats(Array.isArray(payload.chats) ? payload.chats : [])).catch(() => undefined);
    void fetch("/api/plugins", { credentials: "same-origin", cache: "no-store" }).then((response) => response.json()).then((payload) => setPlugins(Array.isArray(payload.plugins) ? payload.plugins : [])).catch(() => undefined);
    void fetch("/api/plugins/github", { credentials: "same-origin", cache: "no-store" }).then((response) => response.json()).then((payload) => {
      setGithubConfigured(payload.configured === true);
      setGithubConnected(payload.connected === true);
      setGithubAccount(payload.account || null);
      setGithubRepos(Array.isArray(payload.repositories) ? payload.repositories : []);
    }).catch(() => undefined);
    if (params.get("githubConnected") === "1") setPluginNotice("GitHub connected successfully.");
    const issue = params.get("pluginError");
    // if (issue === "github_config") setPluginError("GitHub is not configured by the Xedruo administrator yet.");
    if (issue === "github_config") setPluginError("GitHub is temporarily unavailable. Please try again later.");
    else if (issue === "github_state") setPluginError("GitHub authorization expired or could not be verified. Please connect again.");
    else if (issue === "github_denied") setPluginError("GitHub authorization was cancelled.");
    // else if (issue === "github_connect") setPluginError("GitHub could not be connected. Check the OAuth app and database configuration.");
    else if (issue === "github_connect") setPluginError("GitHub could not be connected. Please try again later.");
    else if (issue === "signin") setPluginError("Please sign in to Xedrion before connecting GitHub.");
    window.history.replaceState({}, "", window.location.pathname);
  }, []);

  useEffect(() => {
    try {
      for (const key of [
        "xedruo.central.xedrion-ai",
        "xedruo.central.xedrion-ai.pkce",
        "xedruo.central.xedrion-ai.oauth-state",
        "xedruo.central.xedrion-ai.return",
      ]) {
        sessionStorage.removeItem(key);
        localStorage.removeItem(key);
      }
    } catch {
      // Browser storage may be unavailable.
    }
  }, []);
  
  async function loadChats() {
    try {
      const payload = await chatFetch("/api/chats");
      setChats((Array.isArray(payload.chats) ? payload.chats : []) as ChatItem[]);
    } catch (error) {
      console.error("Could not load Xedrion chat history:", error instanceof Error ? error.message : error);
    }
  }

  useEffect(() => { resultsEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [messages, loading, toolLoading]);

  async function openChat(chat: ChatItem) {
    setActiveChatId(chat.id); setQuery(""); setResult(null); setError(""); setMessages([]); setMenuOpen(false);
    let data: Array<{ role: "user" | "assistant"; content: string; sources?: Source[]; image_url?: string | null }>;
    try {
      const payload = await chatFetch("/api/chats/" + encodeURIComponent(chat.id));
      data = (Array.isArray(payload.messages) ? payload.messages : []) as typeof data;
    } catch { setError("Could not load this conversation. Please try again."); return; }
    setMessages(data.map((m) => ({ role: m.role, content: m.content, sources: Array.isArray(m.sources) ? m.sources : [], imageUrl: m.image_url || undefined })));
    setActiveView("Search");
  }

  async function googleSignIn(switchAccount = false) {
    setAuthBusy(true); setAuthError("");
    try {
      if (switchAccount) await signOutXedrion();
      const response = await fetch("/api/auth/google/login/start", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "Google sign-in could not be started.");
      if (typeof payload.authorizationUrl !== "string" || !payload.authorizationUrl.startsWith("https://")) {
        throw new Error("Central Auth returned an invalid Google authorization URL.");
      }
      window.location.assign(payload.authorizationUrl);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Google sign-in failed.");
      setAuthBusy(false);
    }
  }

  async function signOutXedrion() {
    try {
      const response = await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!response.ok) throw new Error("Unable to complete sign-out.");
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Unable to complete sign-out.");
    }
    setAccountEmail("");
    setHasAccount(false);
    setMessages([]);
    setActiveChatId(null);
    setChats([]);
    setPlugins([]);
  }

  function newChat() {
    setQuery("");
    
    setResult(null);
    setMessages([]);
    setActiveChatId(null);
    setError("");
    setLoading(false);
    setActiveView("Search");
    setToolError("");
    setGeneratedImage("");
    setGeneratedVideo("");
    setToolMode("search");
    setMenuOpen(false);
    setTopActionsOpen(false);
    setChatMenuOpenId(null);
    setAttachmentMenuOpen(false);
    setAttachment(null);
    stopHandsFree();
    stopSpeaking();
  }
  
  // Sends a question. Returns the answer text when it succeeds (hands-free mode speaks it), or null when it fails.
  async function search(event?: FormEvent, preset?: string, images?: string[]): Promise<string | null> {
    event?.preventDefault();
    const q = (preset ?? query).trim();
    if (!q || loading || showVideoGate) return null;
    const nextPromptCount = promptCount + 1;
    setPromptCount(nextPromptCount);
    try { localStorage.setItem("xedrion-prompt-count", String(nextPromptCount)); } catch {}
    const priorMessages = messages.slice(-16);
    setMessages((items) => [...items, { role: "user", content: q, ...(images?.length ? { imageUrl: images[0] } : {}) }]);
    setQuery(""); setLoading(true); setError(""); setResult(null); setActiveView("Search");
    let chatId = activeChatId;
    if (hasAccount && !chatId) {
      try {
        const created = await chatFetch("/api/chats", "POST", { title: q.slice(0, 80) || "New chat" });
        const chat = created.chat as ChatItem | undefined;
        if (chat) { chatId = chat.id; setActiveChatId(chat.id); setChats((items) => [chat, ...items.filter((item) => item.id !== chat.id)]); }
      } catch (error) { console.error("Could not create saved chat:", error instanceof Error ? error.message : error); }
    }
    if (hasAccount && chatId) {
      try { await chatFetch("/api/chats/" + chatId + "/messages", "POST", { role: "user", content: q, sources: [] }); }
      catch (error) { console.error("Could not save user message:", error instanceof Error ? error.message : error); }
    }
    let answerText: string | null = null;
    try {
      let data: SearchResult;
      if (!images?.length && quickGreeting.test(q)) {
        data = { answer: /good morning/i.test(q) ? "Good morning! ☀️ How can I help you today?" : "Hello! 👋 What would you like to explore?", sources: [] };
      } else {
        const response = await fetch("/api/search", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: q, responseMode, ...(images?.length ? { images } : {}), conversation: priorMessages.map((m) => ({ role: m.role, content: m.content })) }) });
        const payload = await response.json() as SearchResult & { error?: string };
        data = payload;
        if (!response.ok) throw new Error(payload.error || "I couldn't complete that search. Please try again.");
      }
      setResult(data);
      answerText = data.answer;
      // setMessages((items) => [...items, { role: "assistant", content: data.answer, sources: data.sources || [], responseMode }]);
      // Job/application cards from the Xedruo Careers plugin ride along with the answer (only for accounts that added it).
      setMessages((items) => [...items, { role: "assistant", content: data.answer, sources: data.sources || [], responseMode, ...(data.careers ? { careers: data.careers } : {}) }]);
      if (hasAccount && chatId) {
        try { await chatFetch("/api/chats/" + chatId + "/messages", "POST", { role: "assistant", content: data.answer, sources: data.sources || [] }); await loadChats(); }
        catch (error) { console.error("Could not save assistant message:", error instanceof Error ? error.message : error); }
      }
    } catch (e) {
      setMessages((items) => { const copy = [...items]; const last = copy[copy.length - 1]; if (last?.role === "user" && last.content === q) copy.pop(); return copy; });
      setError(e instanceof Error ? e.message : "Something went wrong. Please try again.");
    } finally { setLoading(false); }
    return answerText;
  }

  async function copyAnswer(content: string, preserveFormatting = false) {
    const cleanText = preserveFormatting ? content : cleanAnswerText(content);
    try {
      await navigator.clipboard.writeText(cleanText);
      setActionNotice("Answer copied.");
    } catch {
      try {
        const field = document.createElement("textarea");
        field.value = cleanText;
        field.setAttribute("readonly", "");
        field.style.position = "fixed";
        field.style.opacity = "0";
        document.body.appendChild(field);
        field.select();
        const copied = document.execCommand("copy");
        field.remove();
        setActionNotice(copied ? "Answer copied." : "Copy is not available in this browser.");
      } catch {
        setActionNotice("Copy is not available in this browser.");
      }
    }
  }

  // Voice input: sends recorded or uploaded audio to /api/transcribe and puts the text in the question box.
  async function transcribeAudio(audio: Blob, fileName: string) {
    setTranscribing(true);
    setError("");
    try {
      const form = new FormData();
      form.append("audio", audio, fileName);
      const response = await fetch("/api/transcribe", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        body: form,
      });
      const payload = await response.json().catch(() => ({})) as { text?: string; error?: string };
      if (!response.ok) throw new Error(payload.error || "Transcription failed. Please try again.");
      const text = (payload.text || "").trim();
      if (!text) throw new Error("No speech was detected.");
      setQuery((current) => current.trim() ? current.trim() + " " + text : text);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Transcription failed. Please try again.");
    } finally {
      setTranscribing(false);
    }
  }

  async function startRecording() {
    if (recording || transcribing || handsFreeRef.current) return;
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setError("Voice recording is not supported in this browser.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const preferred = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((type) => MediaRecorder.isTypeSupported(type));
      const recorder = preferred ? new MediaRecorder(stream, { mimeType: preferred }) : new MediaRecorder(stream);
      recordedChunks.current = [];
      recorder.ondataavailable = (event) => { if (event.data.size > 0) recordedChunks.current.push(event.data); };
      recorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        const type = recorder.mimeType || preferred || "audio/webm";
        const blob = new Blob(recordedChunks.current, { type });
        recordedChunks.current = [];
        mediaRecorderRef.current = null;
        setRecording(false);
        if (blob.size > 0) void transcribeAudio(blob, "recording." + (type.includes("mp4") ? "mp4" : "webm"));
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      setRecording(true);
      setError("");
    } catch {
      setError("Microphone access was denied or is unavailable.");
    }
  }

  function stopRecording() {
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== "inactive") recorder.stop();
  }

  // Spoken answers: tries the provider voice (/api/speak) first and falls back to the browser's built-in voice if it fails.
  function stopSpeaking() {
    speechRunRef.current += 1;
    const player = audioPlayerRef.current;
    if (player) {
      try { player.pause(); player.removeAttribute("src"); player.load(); } catch { /* audio may be unavailable */ }
    }
    try { window.speechSynthesis?.cancel(); } catch { /* speech may be unavailable */ }
    setSpeakingIndex(null);
  }

  function speakWithBrowserVoice(chunks: string[], index: number, onFinished?: () => void) {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      setSpeakingIndex((value) => (value === index ? null : value));
      setActionNotice("Spoken answers are not supported in this browser.");
      onFinished?.();
      return;
    }
    window.speechSynthesis.cancel();
    setSpeakingIndex(index);
    chunks.forEach((chunk, chunkIndex) => {
      const utterance = new SpeechSynthesisUtterance(chunk);
      utterance.onerror = () => { setSpeakingIndex((value) => (value === index ? null : value)); if (chunkIndex === chunks.length - 1) onFinished?.(); };
      if (chunkIndex === chunks.length - 1) utterance.onend = () => { setSpeakingIndex((value) => (value === index ? null : value)); onFinished?.(); };
      window.speechSynthesis.speak(utterance);
    });
  }

  async function playProviderVoice(chunks: string[], index: number, run: number, player: HTMLAudioElement, onFinished?: () => void) {
    const voice = voiceIdRef.current;
    const fetchChunk = async (text: string): Promise<string> => {
      const response = await fetch("/api/speak", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, voice }),
      });
      if (!response.ok) throw new Error("Voice request failed (" + response.status + ").");
      const blob = await response.blob();
      if (blob.size === 0) throw new Error("Empty audio.");
      return URL.createObjectURL(blob);
    };
    let pending: Promise<string> = fetchChunk(chunks[0]);
    pending.catch(() => undefined);
    for (let position = 0; position < chunks.length; position++) {
      let url: string;
      try { url = await pending; }
      catch {
        if (run !== speechRunRef.current) return;
        // The provider voice failed: read the rest with the browser voice.
        speakWithBrowserVoice(chunks.slice(position), index, onFinished);
        return;
      }
      if (run !== speechRunRef.current) { URL.revokeObjectURL(url); return; }
      // Start fetching the next piece while this one plays.
      if (position + 1 < chunks.length) { pending = fetchChunk(chunks[position + 1]); pending.catch(() => undefined); }
      const played = await playAudioUrl(player, url);
      URL.revokeObjectURL(url);
      if (run !== speechRunRef.current) return;
      if (!played) { speakWithBrowserVoice(chunks.slice(position), index, onFinished); return; }
    }
    if (run === speechRunRef.current) {
      setSpeakingIndex((value) => (value === index ? null : value));
      onFinished?.();
    }
  }

  // Speaks an answer. `onFinished` runs when the reading ends normally (hands-free mode uses it to listen again).
  function speakAnswer(content: string, index: number, onFinished?: () => void) {
    if (!onFinished && speakingIndex === index) { stopSpeaking(); return; }
    stopSpeaking();
    const text = cleanAnswerText(content);
    if (!text) { onFinished?.(); return; }
    const chunks = splitForSpeech(text, PROVIDER_VOICE_CHUNK_CHARS);
    if (!chunks.length) { onFinished?.(); return; }
    // Very long answers use the browser voice so one tap cannot trigger a large number of provider requests.
    if (chunks.length > PROVIDER_VOICE_MAX_CHUNKS) { speakWithBrowserVoice(chunks, index, onFinished); return; }
    const run = speechRunRef.current;
    const player = audioPlayerRef.current ?? new Audio();
    audioPlayerRef.current = player;
    // Unlock audio playback inside the tap (needed on phones), then play the real pieces as they arrive.
    player.src = SILENT_WAV;
    void player.play().catch(() => undefined);
    setSpeakingIndex(index);
    void playProviderVoice(chunks, index, run, player, onFinished);
  }

  // Hands-free mode. Tap the button to start listening, tap again to send what you said, hear the answer, then it listens again.
  function stopHandsFree() {
    handsFreeRef.current = false;
    handsFreeRunRef.current += 1;
    const recorder = handsFreeRecorderRef.current;
    handsFreeRecorderRef.current = null;
    if (recorder) {
      recorder.onstop = null;
      try { if (recorder.state !== "inactive") recorder.stop(); } catch { /* recorder may already be stopped */ }
    }
    try { handsFreeStreamRef.current?.getTracks().forEach((track) => track.stop()); } catch { /* stream may already be closed */ }
    handsFreeStreamRef.current = null;
    handsFreeChunksRef.current = [];
    setHandsFree(false);
    setHandsFreeStage("idle");
    stopSpeaking();
  }

  // Sends the recorded audio for transcription and returns the text, or "" when nothing usable came back.
  async function transcribeForHandsFree(audio: Blob, fileName: string): Promise<string> {
    const form = new FormData();
    form.append("audio", audio, fileName);
    const response = await fetch("/api/transcribe", { method: "POST", credentials: "same-origin", cache: "no-store", body: form });
    const payload = await response.json().catch(() => ({})) as { text?: string; error?: string };
    if (!response.ok) throw new Error(payload.error || "Transcription failed. Please try again.");
    return (payload.text || "").trim();
  }

  // Runs after a recording stops: transcribe, send the question, speak the answer, then listen again.
  async function handleHandsFreeRecording(blob: Blob, fileName: string, run: number) {
    if (run !== handsFreeRunRef.current || !handsFreeRef.current) return;
    setHandsFreeStage("transcribing");
    let text = "";
    try {
      text = await transcribeForHandsFree(blob, fileName);
    } catch (e) {
      if (run !== handsFreeRunRef.current) return;
      setError(e instanceof Error ? e.message : "Transcription failed. Please try again.");
      stopHandsFree();
      return;
    }
    if (run !== handsFreeRunRef.current || !handsFreeRef.current) return;
    if (!text) {
      // Nothing was heard: keep the mode on and listen again.
      setActionNotice("I didn't hear anything. Listening again.");
      void beginHandsFreeListening();
      return;
    }
    setHandsFreeStage("thinking");
    const answer = await search(undefined, text);
    if (run !== handsFreeRunRef.current || !handsFreeRef.current) return;
    if (!answer) {
      // The search failed and already showed its own error message, so leave hands-free mode.
      stopHandsFree();
      return;
    }
    setHandsFreeStage("speaking");
    // Speak the answer with the chosen voice. When it finishes, listen again.
    speakAnswer(answer, -1, () => {
      if (run !== handsFreeRunRef.current || !handsFreeRef.current) return;
      void beginHandsFreeListening();
    });
  }

  async function beginHandsFreeListening() {
    if (!handsFreeRef.current) return;
    const run = handsFreeRunRef.current;
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setError("Voice recording is not supported in this browser.");
      stopHandsFree();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!handsFreeRef.current || run !== handsFreeRunRef.current) { stream.getTracks().forEach((track) => track.stop()); return; }
      const preferred = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((type) => MediaRecorder.isTypeSupported(type));
      const recorder = preferred ? new MediaRecorder(stream, { mimeType: preferred }) : new MediaRecorder(stream);
      handsFreeChunksRef.current = [];
      recorder.ondataavailable = (event) => { if (event.data.size > 0) handsFreeChunksRef.current.push(event.data); };
      recorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        handsFreeStreamRef.current = null;
        handsFreeRecorderRef.current = null;
        const type = recorder.mimeType || preferred || "audio/webm";
        const blob = new Blob(handsFreeChunksRef.current, { type });
        handsFreeChunksRef.current = [];
        if (blob.size === 0) {
          if (run === handsFreeRunRef.current && handsFreeRef.current) void beginHandsFreeListening();
          return;
        }
        void handleHandsFreeRecording(blob, "recording." + (type.includes("mp4") ? "mp4" : "webm"), run);
      };
      handsFreeStreamRef.current = stream;
      handsFreeRecorderRef.current = recorder;
      recorder.start();
      setHandsFreeStage("listening");
      setError("");
    } catch {
      setError("Microphone access was denied or is unavailable.");
      stopHandsFree();
    }
  }

  // The hands-free button: first tap starts listening, a tap while listening sends it, a tap at any other time turns the mode off.
  function toggleHandsFree() {
    if (!handsFreeRef.current) {
      if (recording || transcribing || loading || toolLoading) return;
      stopSpeaking();
      handsFreeRef.current = true;
      handsFreeRunRef.current += 1;
      setHandsFree(true);
      void beginHandsFreeListening();
      return;
    }
    if (handsFreeStage === "listening") {
      const recorder = handsFreeRecorderRef.current;
      if (recorder && recorder.state !== "inactive") recorder.stop();
      return;
    }
    stopHandsFree();
  }
  
  async function sendFeedback(index: number, rating: "helpful" | "needs_work", feedbackNote = "") {
    const message = messages[index];
    if (!message || message.role !== "assistant" || message.feedbackStatus) return;
    const question = [...messages.slice(0, index)].reverse().find((item) => item.role === "user")?.content || "";
    if (!question.trim()) return;
    setMessages((items) => items.map((item, itemIndex) => itemIndex === index ? { ...item, feedbackStatus: "saving" } : item));
    const lowerQuestion = question.toLowerCase();
    const taskType = /\b(football|soccer|match|score|result|arsenal|manchester city|premier league|sports?)\b/.test(lowerQuestion)
      ? "sports"
      : /\b(excel|spreadsheet|csv|xlsx|uploaded file|analyse this file|analyze this file)\b/.test(lowerQuestion)
        ? "file_analysis"
        : /\b(code|coding|typescript|javascript|python|api|debug|error|deploy)\b/.test(lowerQuestion)
          ? "coding"
          : /\b(business|company|startup|revenue|market|strategy)\b/.test(lowerQuestion)
            ? "business"
            : "general";
    try {
      const response = await fetch("/api/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: question, answer: message.content, rating, taskType, feedbackNote: rating === "needs_work" ? [feedbackReason, feedbackNote.trim()].filter(Boolean).join(": ") : "" }),
      });
      if (!response.ok) throw new Error("Feedback could not be saved");
      setMessages((items) => items.map((item, itemIndex) => itemIndex === index ? { ...item, feedbackStatus: rating } : item));
      setFeedbackForIndex(null);
      setFeedbackComment("");
      setFeedbackReason("incorrect");
    } catch {
      setMessages((items) => items.map((item, itemIndex) => itemIndex === index ? { ...item, feedbackStatus: undefined } : item));
      setError("Xedrion couldn't save your feedback. Please try again.");
    }
  }

  async function submitComposer() {
    let prompt = query.trim();
    if (!attachment && /^(stop|cancel|never mind|nevermind|abort|don't continue)[.!\s]*$/i.test(prompt) && toolLoading) {
      mediaAbortRef.current?.abort();
      mediaAbortRef.current = null;
      setToolLoading(false);
      setToolError("");
      setQuery("");
      setToolMode("search");
      return;
    }
    if (!prompt && !attachment) return;
    if (attachment) {
      const file = attachment;
      const ext = file.name.split(".").pop()?.toLowerCase() || "";
      try {
        if (["xlsx", "xls", "csv"].includes(ext)) {
          const workbook = ext === "csv"
            ? XLSX.read(await file.text(), { type: "string" })
            : XLSX.read(await file.arrayBuffer(), { type: "array" });
          const sheets = workbook.SheetNames.slice(0, 5).map((name) => {
            const sheet = workbook.Sheets[name];
            const grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: "", raw: true });
            const trimmed = grid.slice(0, 1201).map((row) => row.slice(0, 40));
            const headers = (trimmed[0] || []).map((value, index) => String(value || "Column " + (index + 1)));
            const rows = trimmed.slice(1).map((row) => Object.fromEntries(headers.map((header, index) => [header, row[index] ?? ""])));
            return { name, headers, rows, totalRows: Math.max(0, grid.length - 1), truncated: grid.length > 1201 };
          });
          setAttachment(null);
          setMessages((items) => [...items, { role: "user", content: (prompt || "Analyse this spreadsheet, perform the requested calculations and logical checks, and prepare a downloadable report.") + "\n\nUploaded spreadsheet: " + file.name }]);
          setLoading(true);
          setError("");
          setResult(null);
          setActiveView("Search");
          try {
            const response = await fetch("/api/files/analyze", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ fileName: file.name, prompt: prompt || "Analyse the report. Identify key findings, errors, missing values, unusual values, trends, and any useful calculations or logical tests supported by the columns.", sheets }),
            });
            const payload = await response.json();
            if (!response.ok) throw new Error(payload.error || "The spreadsheet could not be analysed.");
            const analysis = String(payload.analysis || "").trim();
            if (!analysis) throw new Error("The analysis returned no results. Please try again.");
            const output = XLSX.utils.book_new();
            const analysisRows = [["Xedrion AI — Spreadsheet Analysis"], ["File", file.name], ["Generated", new Date().toISOString()], [], ...analysis.split(/\r?\n/).map((line: string) => [line])];
            XLSX.utils.book_append_sheet(output, XLSX.utils.aoa_to_sheet(analysisRows), "Analysis");
            for (const name of workbook.SheetNames.slice(0, 5)) {
              const original = workbook.Sheets[name];
              XLSX.utils.book_append_sheet(output, original, name.slice(0, 31));
            }
            const bytes = XLSX.write(output, { bookType: "xlsx", type: "array" });
            const downloadUrl = URL.createObjectURL(new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
            const downloadName = file.name.replace(/\.(xlsx|xls|csv)$/i, "") + "-analysis.xlsx";
            const preview = analysis.length > 9000 ? analysis.slice(0, 9000) + "\n\n[Preview shortened. Download the Excel report for the complete analysis.]" : analysis;
            setMessages((items) => [...items, { role: "assistant", content: preview, downloadUrl, downloadName }]);
          } catch (analysisError) {
            setError(analysisError instanceof Error ? analysisError.message : "Spreadsheet analysis failed.");
          } finally {
            setLoading(false);
          }
          return;
        } else if (["txt", "md", "json"].includes(ext)) {
          prompt = [prompt, "Attached file: " + file.name, (await file.text()).slice(0, 18000)].filter(Boolean).join("\n\n");
        } else if (ext === "pdf") {
          const { text } = await extractText(file, { mergePages: true });
          prompt = [prompt, "Attached PDF: " + file.name, String(text || "").slice(0, 18000)].filter(Boolean).join("\n\n");
        } else if (file.type.startsWith("image/")) {
          // Pictures go to the vision model: resize in the browser, then send with the question.
          if (loading || showVideoGate) return;
          const dataUrl = await prepareImageDataUrl(file);
          setAttachment(null);
          setQuery("");
          void search(undefined, prompt || "Describe this image.", [dataUrl]);
          return;
        } else if (file.type.startsWith("video/")) {
          prompt = [prompt, "Attached video: " + file.name].filter(Boolean).join("\n\n");
        } else {
          prompt = [prompt, "Attached file: " + file.name].filter(Boolean).join("\n\n");
        }
      } catch (e) {
        setError(e instanceof Error ? "Could not read the attachment: " + e.message : "Could not read the attachment.");
        return;
      }
      setAttachment(null);
    }
    if (!prompt.trim()) return;
    const stopOrPraise = /^(stop|cancel|thanks|thank you|love it|i like it|looks good|perfect|great|nice|that's good)[.!\s]*$/i.test(prompt);
    const imageIntent = !stopOrPraise && /\b(generate|create|draw|make|design|produce|render|show me|give me)\b/i.test(prompt) &&
      /\b(image|picture|photo|illustration|artwork|poster|product shot|product image|commerce|commercial|advert|ad creative|logo|banner|thumbnail|cover art)\b/i.test(prompt);
    if (imageIntent) {
      setToolMode("image");
      void runMediaTool("image", prompt);
    } else if (isFileGenerationIntent(prompt)) {
      setToolMode("file");
      void runMediaTool("file", prompt);
    } else if (toolMode === "search" || toolMode === "image") {
      void search(undefined, prompt);
    } else {
      void runMediaTool(toolMode, prompt);
    }
    setQuery("");
  }

  async function runMediaTool(modeOverride?: ToolMode, promptOverride?: string) {
    const mode = modeOverride ?? toolMode;
    const prompt = (promptOverride ?? query).trim();
    if (!prompt || toolLoading) return;
    if (mode === "image" || mode === "video" || mode === "file") {
      setMessages((items) => [...items, { role: "user", content: prompt }]);
      setQuery("");
    }
    setToolLoading(true);
    setToolError("");
    setGeneratedImage("");
    setGeneratedVideo("");
    try {
      if (mode === "image" || mode === "video") {
        const controller = new AbortController();
        mediaAbortRef.current = controller;
        const response = await fetch(mode === "image" ? "/api/media/image" : "/api/media/video", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt }), signal: controller.signal,
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "The media could not be generated.");
        if (mode === "image") {
          setGeneratedImage(data.image);
          setToolMode("search");
          setMessages((items) => [...items, { role: "assistant", content: "Created one image based on your request.", imageUrl: data.image }]);
          if (hasAccount) {
            try {
              let chatId = activeChatId;
              if (!chatId) {
                const created = await chatFetch("/api/chats", "POST", { title: prompt.slice(0, 80) || "Image generation" });
                const chat = created.chat as ChatItem | undefined;
                if (chat) { chatId = chat.id; setActiveChatId(chat.id); setChats((items) => [chat, ...items.filter((item) => item.id !== chat.id)]); }
              }
              if (chatId) {
                await chatFetch("/api/chats/" + chatId + "/messages", "POST", { role: "user", content: prompt, sources: [] });
                await chatFetch("/api/chats/" + chatId + "/messages", "POST", { role: "assistant", content: "Here is the image I generated for your prompt.", imageUrl: data.image, sources: [] });
                await loadChats();
              }
            } catch (error) { console.error("Could not save generated image chat:", error instanceof Error ? error.message : error); }
          }
        }
        else if (data.videoUrl) setGeneratedVideo(data.videoUrl);
        // else throw new Error(data.message || "The video job was accepted, but completed-video retrieval is not configured yet.");
        else throw new Error(data.message || "Your video could not be retrieved right now. Please try again later.");
      } else if (mode === "file") {
        const lowerPrompt = prompt.toLowerCase();
        const explicitPdf = /\b(pdf|portable document format|save as pdf|export as pdf)\b/.test(lowerPrompt);
        const explicitWord = /\b(word|docx|editable document)\b/.test(lowerPrompt);
        const explicitExcel = /\b(excel|xlsx|spreadsheet|workbook)\b/.test(lowerPrompt);
        const isCvRequest = /\b(cv|resume|résumé)\b/.test(lowerPrompt);
        const isSpreadsheetRequest = /\b(excel|spreadsheet|workbook|shop budget|budget sheet)\b/.test(lowerPrompt);
        // Explicit format instructions always win over automatic document-type defaults.
        const inferredFormat: FileFormat = explicitPdf ? "pdf" : explicitWord ? "docx" : explicitExcel || isSpreadsheetRequest ? "xlsx" : isCvRequest ? "docx" : fileFormat;
        const inferredTitle = isCvRequest ? "Professional CV" : isSpreadsheetRequest ? "Shop Budget" : (fileTitle || "Xedrion document");
        setFileFormat(inferredFormat);
        setFileTitle(inferredTitle);
        const draftResponse = await fetch("/api/files/draft", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: inferredTitle, prompt, format: inferredFormat }),
        });
        const draft = await draftResponse.json().catch(() => ({}));
        if (!draftResponse.ok) throw new Error(draft.error || "Xedrion could not draft the requested document.");
        const content = typeof draft.content === "string" ? draft.content : "";
        if (!content.trim()) throw new Error("Xedrion returned an empty document. Please try again.");
        const response = await fetch("/api/files/generate", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: inferredTitle, content, format: inferredFormat }),
        });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error || "The file could not be generated.");
        }
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const downloadName = inferredTitle.toLowerCase().replace(/[^a-z0-9]+/g, "-") + "." + inferredFormat;
        setMessages((items) => [...items, { role: "assistant", content: "Your " + inferredFormat.toUpperCase() + " file is ready: " + inferredTitle + ". Use the download link below to save it. Request any edits you need.", downloadUrl: url, downloadName }]);
      }
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        setToolError(e instanceof Error ? e.message : "Something went wrong.");
      }
    } finally {
      mediaAbortRef.current = null;
      setToolLoading(false);
    }
  }

  function togglePin(chatId: string) {
    setPinnedChatIds((ids) => ids.includes(chatId) ? ids.filter((id) => id !== chatId) : [chatId, ...ids]);
    setChatMenuOpenId(null);
    setTopActionsOpen(false);
  }

  async function shareChat(chat: ChatItem | null = null) {
    let shareMessages: { role: "user" | "assistant"; content: string }[] = messages;
    const title = chat?.title || chats.find((item) => item.id === activeChatId)?.title || "Xedrion AI chat";
    if (chat && chat.id !== activeChatId) {
      try {
        const payload = await chatFetch("/api/chats/" + encodeURIComponent(chat.id));
        const rows = (Array.isArray(payload.messages) ? payload.messages : []) as Array<{ role: "user" | "assistant"; content: string }>;
        shareMessages = rows.map((item) => ({ role: item.role, content: item.content }));
      } catch { setActionNotice("Could not load this chat to share."); return; }
    }
    const shareText = title + "\n\n" + shareMessages.map((item) => (item.role === "user" ? "You: " : "Xedrion AI: ") + item.content).join("\n\n");
    if (!shareMessages.length) { setActionNotice("There are no messages to share yet."); return; }
    try {
      if (typeof navigator !== "undefined" && navigator.share) await navigator.share({ title, text: shareText });
      else if (typeof navigator !== "undefined" && navigator.clipboard) { await navigator.clipboard.writeText(shareText); setActionNotice("Chat copied to clipboard to share."); }
      else setActionNotice("Sharing is not available in this browser.");
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return;
      setActionNotice("Could not share this chat. Please try again.");
    }
    setChatMenuOpenId(null);
    setTopActionsOpen(false);
  }

  async function deleteChat(chat: ChatItem | null = null) {
    const chatId = chat?.id || activeChatId;
    if (!chatId) {
      if (window.confirm("Clear this unsaved chat from the current view?")) newChat();
      setTopActionsOpen(false);
      return;
    }
    if (!window.confirm("Delete this chat? This action cannot be undone.")) return;
    if (!hasAccount) {
      if (chatId === activeChatId) newChat();
      setChats((items) => items.filter((item) => item.id !== chatId));
      setPinnedChatIds((ids) => ids.filter((id) => id !== chatId));
      setChatMenuOpenId(null);
      setTopActionsOpen(false);
      return;
    }
    try { await chatFetch("/api/chats/" + encodeURIComponent(chatId), "DELETE"); }
    catch { setActionNotice("Chat was not deleted. Please try again."); return; }
    setChats((items) => items.filter((item) => item.id !== chatId));
    setPinnedChatIds((ids) => ids.filter((id) => id !== chatId));
    if (chatId === activeChatId) newChat();
    setChatMenuOpenId(null);
    setTopActionsOpen(false);
    setActionNotice("Chat deleted.");
  }
    async function pluginRequest(path: string, method = "GET", body?: unknown) {
    const response = await fetch(path, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({}));
    // if (!response.ok) throw new Error(payload.error || "Plugin request failed.");
    // Keep the HTTP status so callers can tell "not signed in" apart from real failures.
    if (!response.ok) throw Object.assign(new Error(payload.error || "Plugin request failed."), { status: response.status });
    return payload;
  }
  async function loadPlugins() {
    setPluginBusy(true); setPluginError("");
    try {
      const payload = await pluginRequest("/api/plugins");
      const items = Array.isArray(payload.plugins) ? payload.plugins as PluginConnection[] : [];
      setPlugins(items);
      if (items.length) {
        // const selected = items.find((item) => item.id === selectedPluginId) || items[0];
        // Prefer an enabled plugin: the tool runner only lists connected ones.
        const selected = items.find((item) => item.id === selectedPluginId && item.status === "connected") || items.find((item) => item.status === "connected") || items[0];
        setSelectedPluginId(selected.id);
        if (!selectedPluginTool || !selected.tools?.some((tool) => tool.name === selectedPluginTool)) setSelectedPluginTool(selected.tools?.[0]?.name || "");
      } else { setSelectedPluginId(""); setSelectedPluginTool(""); }
    // } catch (error) { setPluginError(error instanceof Error ? error.message : "Could not load plugins."); }
    } catch (error) {
      // Guests get a sign-in prompt in the page instead of an error box.
      if ((error as { status?: number }).status === 401) { setPlugins([]); setSelectedPluginId(""); setSelectedPluginTool(""); return; }
      setPluginError(error instanceof Error ? error.message : "Could not load plugins.");
    }
    finally { setPluginBusy(false); }
  }
  async function loadGithub() {
    setGithubBusy(true);
    try {
      const response = await fetch("/api/plugins/github", { credentials: "same-origin", cache: "no-store" });
      const payload = await response.json().catch(() => ({}));
      // Guests: show the normal "Connect GitHub" button (it opens sign-in) instead of an error or "unavailable".
      if (response.status === 401) { setGithubConfigured(true); setGithubConnected(false); setGithubAccount(null); setGithubRepos([]); return; }
      if (!response.ok) throw new Error(payload.error || "Could not load GitHub.");
      setGithubConfigured(payload.configured === true);
      setGithubConnected(payload.connected === true);
      setGithubAccount(payload.account || null);
      setGithubRepos(Array.isArray(payload.repositories) ? payload.repositories : []);
    } catch (error) {
      setPluginError(error instanceof Error ? error.message : "Could not load GitHub.");
    } finally { setGithubBusy(false); }
  }
  async function disconnectGithub() {
    if (!window.confirm("Disconnect GitHub from your Xedrion account?")) return;
    setGithubBusy(true); setPluginError("");
    try {
      const response = await fetch("/api/plugins/github", { method: "DELETE", credentials: "same-origin", cache: "no-store" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "Could not disconnect GitHub.");
      setGithubConnected(false); setGithubAccount(null); setGithubRepos([]);
      setPluginNotice("GitHub disconnected. You can reconnect at any time.");
    } catch (error) { setPluginError(error instanceof Error ? error.message : "Could not disconnect GitHub."); }
    finally { setGithubBusy(false); }
  }

  async function loadProviderConnections() {
    setProviderBusy(true);
    setProviderError("");
    try {
      const status = await pluginRequest("/api/integrations/status");
      const readiness = status.providers as { google?: ProviderReadiness; figma?: ProviderReadiness } | undefined;
      // setProviderReadiness({
      //   google: readiness?.google || { ready: false, missing: ["Readiness could not be checked"] },
      //   figma: readiness?.figma || { ready: false, missing: ["Readiness could not be checked"] },
      // });
      setProviderReadiness({
        google: readiness?.google || { ready: false, missing: [] },
        figma: readiness?.figma || { ready: false, missing: [] },
      });
      if (status.databaseReady !== true) {
        setProviderConnections({});
        return;
      }
      const payload = await pluginRequest("/api/integrations");
      const connections: Record<string, { display_name: string; provider_user_id: string }> = {};
      for (const item of (Array.isArray(payload.connections) ? payload.connections : []) as Array<Record<string, unknown>>) {
        if (typeof item.provider === "string") {
          connections[item.provider] = {
            display_name: String(item.display_name || "Connected account"),
            provider_user_id: String(item.provider_user_id || ""),
          };
        }
      }
      setProviderConnections(connections);
    } catch (error) {
      setProviderError(error instanceof Error ? error.message : "Could not load Google and Figma integrations.");
    } finally {
      setProviderBusy(false);
    }
  }

  useEffect(() => {
    if (activeView === "Plug-in" && hasAccount) void loadProviderConnections();
  }, [activeView, hasAccount]);

  async function disconnectProvider(provider: "google" | "figma") {
    const name = provider === "google" ? "Google Workspace" : "Figma";
    if (!window.confirm("Disconnect " + name + " from Xedrion?")) return;
    setProviderBusy(true);
    setProviderError("");
    try {
      await pluginRequest("/api/integrations/" + provider + "/connection", "DELETE");
      setProviderConnections((items) => { const next = { ...items }; delete next[provider]; return next; });
      if (provider === "google") setGoogleItems([]);
      if (provider === "figma") { setFigmaFile(null); setFigmaFileUrl(""); }
    } catch (error) {
      setProviderError(error instanceof Error ? error.message : "Could not disconnect " + name + ".");
    } finally {
      setProviderBusy(false);
    }
  }

  async function loadGoogleResource(kind: string) {
    setGoogleKind(kind);
    setGoogleLoading(true);
    setProviderError("");
    try {
      const payload = await pluginRequest("/api/integrations/google/resources?kind=" + encodeURIComponent(kind));
      setGoogleItems(Array.isArray(payload.items) ? payload.items as ProviderItem[] : []);
    } catch (error) {
      setProviderError(error instanceof Error ? error.message : "Could not load Google Workspace data.");
      setGoogleItems([]);
    } finally {
      setGoogleLoading(false);
    }
  }

  async function loadFigmaFile(event: FormEvent) {
    event.preventDefault();
    if (!figmaFileUrl.trim()) { setProviderError("Paste a Figma file link first."); return; }
    setFigmaLoading(true);
    setProviderError("");
    setFigmaFile(null);
    try {
      const payload = await pluginRequest("/api/integrations/figma/resources?url=" + encodeURIComponent(figmaFileUrl.trim()));
      setFigmaFile(payload.file as typeof figmaFile);
    } catch (error) {
      setProviderError(error instanceof Error ? error.message : "Could not read this Figma file.");
    } finally {
      setFigmaLoading(false);
    }
  }

  async function connectPlugin(event: FormEvent) {
    // event.preventDefault(); setPluginBusy(true); setPluginError(""); setPluginNotice(""); setPluginToolResult("");
    event.preventDefault();
    if (!hasAccount) { setAuthDialogOpen(true); return; }
    setPluginBusy(true); setPluginError(""); setPluginNotice(""); setPluginToolResult("");
    try {
      const payload = await pluginRequest("/api/plugins", "POST", { serverUrl: pluginUrl.trim(), name: pluginName.trim() });
      const item = payload.plugin as PluginConnection;
      setPlugins((items) => [item, ...items.filter((plugin) => plugin.id !== item.id)]);
      setSelectedPluginId(item.id);
      setPluginUrl(""); setPluginName("");
      setPluginNotice("Plugin connected. " + (item.tools?.length || 0) + " tool(s) discovered.");
    } catch (error) { setPluginError(error instanceof Error ? error.message : "Could not connect to this MCP server."); }
    finally { setPluginBusy(false); }
  }
    async function changePluginStatus(plugin: PluginConnection) {
    setPluginBusy(true); setPluginError(""); setPluginNotice("");
    try {
      const status = plugin.status === "disabled" ? "connected" : "disabled";
      await pluginRequest("/api/plugins", "PATCH", { id: plugin.id, status });
      setPlugins((items) => items.map((item) => item.id === plugin.id ? { ...item, status } : item));
      setPluginNotice(status === "connected" ? "Plugin enabled." : "Plugin disabled.");
    } catch (error) { setPluginError(error instanceof Error ? error.message : "Could not update plugin."); }
    finally { setPluginBusy(false); }
  }
  async function removePlugin(plugin: PluginConnection) {
    if (!window.confirm("Remove " + plugin.name + " from your plugins?")) return;
    setPluginBusy(true); setPluginError(""); setPluginNotice("");
    try {
      await pluginRequest("/api/plugins?id=" + encodeURIComponent(plugin.id), "DELETE");
      setPlugins((items) => items.filter((item) => item.id !== plugin.id));
      if (selectedPluginId === plugin.id) { setSelectedPluginId(""); setSelectedPluginTool(""); }
      setPluginNotice("Plugin removed.");
    } catch (error) { setPluginError(error instanceof Error ? error.message : "Could not remove plugin."); }
    finally { setPluginBusy(false); }
  }
  // Old version: parsed raw JSON (showing the browser's SyntaxError text on mistakes) and always showed the raw result JSON.
  // async function executePluginTool(event: FormEvent) {
  //   event.preventDefault(); setPluginBusy(true); setPluginError(""); setPluginNotice(""); setPluginToolResult("");
  //   try {
  //     const args = JSON.parse(pluginArguments || "{}");
  //     const payload = await pluginRequest("/api/plugins/execute", "POST", { pluginId: selectedPluginId, toolName: selectedPluginTool, arguments: args });
  //     setPluginToolResult(JSON.stringify(payload.result, null, 2));
  //     setPluginNotice("Tool executed successfully.");
  //   } catch (error) { setPluginError(error instanceof Error ? error.message : "Tool execution failed."); }
  //   finally { setPluginBusy(false); }
  // }
  async function executePluginTool(event: FormEvent) {
    event.preventDefault(); setPluginError(""); setPluginNotice(""); setPluginToolResult("");
    let args: unknown;
    try { args = JSON.parse(pluginArguments.trim() || "{}"); }
    catch { setPluginError("The tool inputs aren't valid JSON. Use double quotes around names and text, for example {\"query\": \"hello\"}."); return; }
    if (!args || typeof args !== "object" || Array.isArray(args)) { setPluginError("The tool inputs must be a JSON object, for example {\"query\": \"hello\"}."); return; }
    const pluginLabel = plugins.find((item) => item.id === selectedPluginId)?.name || "this plugin";
    if (!window.confirm("Run \"" + selectedPluginTool + "\" from " + pluginLabel + "? The plugin will receive the inputs you entered and may act on your behalf.")) return;
    setPluginBusy(true);
    try {
      const payload = await pluginRequest("/api/plugins/execute", "POST", { pluginId: selectedPluginId, toolName: selectedPluginTool, arguments: args });
      const output = readableToolResult(payload.result);
      setPluginToolResult(output.text);
      if (output.isError) setPluginError("The tool reported a problem. See the details below.");
      else setPluginNotice("Tool ran successfully.");
    } catch (error) { setPluginError(error instanceof Error ? error.message : "Tool execution failed."); }
    finally { setPluginBusy(false); }
  }

  // Pre-fill the inputs box with the selected tool's fields so users don't have to write JSON from scratch.
  useEffect(() => {
    const tool = plugins.find((item) => item.id === selectedPluginId)?.tools?.find((item) => item.name === selectedPluginTool);
    setPluginArguments(tool ? argumentTemplate(tool) : "{}");
  // Only re-fill when the selection changes, not when the plugin list refreshes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPluginId, selectedPluginTool]);

  // Load account-linked plugin data once the session is known (the menu click may happen before sign-in finishes).
  useEffect(() => {
    if (activeView === "Plug-in" && hasAccount) { void loadPlugins(); void loadGithub(); }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeView, hasAccount]);

  function chooseView(view: string) {
    setActiveView(view);
    setMenuOpen(false);
    // if (view === "Plug-in") { setPluginError(""); setPluginNotice(""); void loadPlugins(); void loadGithub(); }
    // Signed-in loading is handled by the [activeView, hasAccount] effect; guests only need the GitHub/plugin state reset.
    if (view === "Plug-in") { setPluginError(""); setPluginNotice(""); if (!hasAccount) { void loadPlugins(); void loadGithub(); } }
    if (view === "New chat") newChat();
  }

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("plugin") !== "github") return;
    setActiveView("Plug-in");
    void loadPlugins();
    void loadGithub();
    if (params.get("githubConnected") === "1") setPluginNotice("GitHub connected successfully.");
    const issue = params.get("pluginError");
    // if (issue === "github_config") setPluginError("GitHub is not configured by the Xedruo administrator yet.");
    if (issue === "github_config") setPluginError("GitHub is temporarily unavailable. Please try again later.");
    else if (issue === "github_state") setPluginError("GitHub authorization expired or could not be verified. Please connect again.");
    else if (issue === "github_denied") setPluginError("GitHub authorization was cancelled.");
    // else if (issue === "github_connect") setPluginError("GitHub could not be connected. Check the OAuth app and database configuration.");
    else if (issue === "github_connect") setPluginError("GitHub could not be connected. Please try again later.");
    else if (issue === "signin") setPluginError("Please sign in to Xedrion before connecting GitHub.");
    window.history.replaceState({}, "", window.location.pathname);
  }, []);

  // Google/Figma OAuth routes return to /?integration=<status>; show the result in the plugin view.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = params.get("integration");
    if (!result) return;
    setActiveView("Plug-in");
    void loadPlugins();
    void loadGithub();
    if (result === "connected") setPluginNotice("Account connected successfully.");
    else if (result === "cancelled") setProviderError("Connection was cancelled.");
    else if (result === "unavailable") setProviderError("This integration is temporarily unavailable. Please try again later.");
    else setProviderError("The account could not be connected. Please try again.");
    window.history.replaceState({}, "", window.location.pathname);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the AI search workspace available to guests. Central Xedruo authentication
  // enables account-linked features, but must never block the core search interface.
        return (
    <main className={`app-shell ${menuOpen ? "menu-open" : ""}`}>
      <header className="topbar">
        <div className="brand-area brand-area-stacked">
          <div className="brand-wordmark"><Link className="brand-name" href="/" onClick={(event) => { event.preventDefault(); newChat(); }}>Xedrion</Link><span className="brand-ai">AI</span></div>
          <button type="button" className="nav-toggle-button nav-grid-button" onClick={() => setMenuOpen((open) => !open)} aria-label={menuOpen ? "Close navigation menu" : "Open navigation menu"} aria-expanded={menuOpen}>
            <span className="nav-grid-icon" aria-hidden="true"><i /><i /><i /><i /></span>
          </button>
        </div>
        <div className="topbar-right">{!accountEmail && <button className="signin-top" onClick={() => setAuthDialogOpen(true)}>Get Started</button>}<button type="button" className="top-icon-button" onClick={newChat} aria-label="New chat" title="New chat">✎</button><div className="top-actions-anchor"><button type="button" className="top-icon-button" aria-label="Current chat options" aria-expanded={topActionsOpen} onClick={() => { setTopActionsOpen((open) => !open); setChatMenuOpenId(null); }}>⋯</button>{topActionsOpen && <div className="chat-action-menu top-action-menu" role="menu"><button role="menuitem" onClick={() => void shareChat()}>↗ <span>Share current chat</span></button><button role="menuitem" onClick={() => activeChatId ? togglePin(activeChatId) : setActionNotice("Start and save a chat before pinning it.")}>⌖ <span>{activeChatId && pinnedChatIds.includes(activeChatId) ? "Unpin current chat" : "Pin current chat"}</span></button><button role="menuitem" className="danger-action" onClick={() => void deleteChat()}>⌫ <span>Delete current chat</span></button></div>}</div></div>
      </header>

      {menuOpen && <button className="menu-backdrop" aria-label="Close menu" onClick={() => setMenuOpen(false)} />}
      <aside className={`side-menu ${menuOpen ? "open" : ""}`} aria-label="Xedrion navigation">
        <div className="menu-top"><span className="menu-title">Xedrion</span><button className="icon-button" onClick={() => setMenuOpen(false)} aria-label="Close menu">×</button></div>
        <button className="menu-item primary" onClick={() => chooseView("New chat")}><span className="menu-icon">＋</span> New chat</button>
        <button className={`menu-item ${activeView === "Search" ? "selected" : ""}`} onClick={() => chooseView("Search")}><span className="menu-icon">⌕</span> Search</button>
        <div className="menu-section-label">WORKSPACE</div>
        <button className={`menu-item ${userMenuExpanded ? "selected" : ""}`} onClick={() => setUserMenuExpanded((open) => !open)} aria-expanded={userMenuExpanded}><span className="menu-icon">♙</span> User <span className="menu-chevron">{userMenuExpanded ? "⌄" : "›"}</span></button>
        {userMenuExpanded && <div className="user-submenu">
          
          <button className="menu-item nested" onClick={() => { setActiveView("Referral"); setMenuOpen(false); }}><span className="menu-icon">↗</span> Referral</button>
        </div>}
        <button className={`menu-item ${activeView === "Project" ? "selected" : ""}`} onClick={() => chooseView("Project")}><span className="menu-icon">▦</span> Project <span className="menu-chevron">›</span></button>
        <button className={`menu-item ${activeView === "Plug-in" ? "selected" : ""}`} onClick={() => chooseView("Plug-in")}><span className="menu-icon">⌘</span> Plug-in <span className="menu-chevron">›</span></button>
        <div className="menu-divider" />
        <div className="menu-section-label history-heading">CHAT HISTORY</div>
        <div className="history-scroll" aria-label="Scrollable chat history">
          {chats.length ? [...chats].sort((a, b) => Number(pinnedChatIds.includes(b.id)) - Number(pinnedChatIds.includes(a.id)) || new Date(b.updated_at || 0).getTime() - new Date(a.updated_at || 0).getTime()).map((chat) => <div className={`history-row ${chat.id === activeChatId ? "active" : ""}`} key={chat.id}><button className="history-item" onClick={() => void openChat(chat)} title={chat.title}>{pinnedChatIds.includes(chat.id) ? "⌖ " : ""}{chat.title}</button><div className="history-actions"><button type="button" className="history-more" aria-label={`Options for ${chat.title}`} aria-expanded={chatMenuOpenId === chat.id} onClick={() => { setChatMenuOpenId((id) => id === chat.id ? null : chat.id); setTopActionsOpen(false); }}>⋯</button>{chatMenuOpenId === chat.id && <div className="chat-action-menu history-action-menu" role="menu"><button role="menuitem" onClick={() => { setChatMenuOpenId(null); void openChat(chat); }}>↗ <span>View chat</span></button><button role="menuitem" onClick={() => togglePin(chat.id)}>⌖ <span>{pinnedChatIds.includes(chat.id) ? "Unpin chat" : "Pin chat"}</span></button><button role="menuitem" onClick={() => void shareChat(chat)}>⇧ <span>Share chat</span></button><button role="menuitem" className="danger-action" onClick={() => void deleteChat(chat)}>⌫ <span>Delete chat</span></button></div>}</div></div>) : <p className="empty-history">{accountEmail ? "Your saved chats will appear here." : "Sign in to save and reopen chats."}</p>}
        </div>
        <div className="menu-bottom"><div className="user-avatar">{accountEmail ? accountEmail[0].toUpperCase() : "•"}</div><div className="account-summary"><strong>{accountEmail ? "Signed in" : "Guest"}</strong><small>{accountEmail ? "Account active" : "Sign in to sync history"}</small>{accountEmail && <div className="account-actions"><button onClick={() => void googleSignIn(true)} disabled={authBusy}>Switch account</button><button onClick={async () => { await signOutXedrion(); }}>Sign out</button></div>}</div></div>
      </aside>

      {actionNotice && <div className="action-notice" role="status"><span>{actionNotice}</span><button type="button" aria-label="Dismiss notice" onClick={() => setActionNotice("")}>×</button></div>}

      <input ref={cameraInput} className="hidden-file-input" type="file" accept="image/*" capture="environment" onChange={(e) => setAttachment(e.target.files?.[0] ?? null)} />
      <input ref={photoInput} className="hidden-file-input" type="file" accept="image/*" onChange={(e) => setAttachment(e.target.files?.[0] ?? null)} />
      <input ref={fileInput} className="hidden-file-input" type="file" accept=".pdf,.doc,.docx,.txt,.csv,.xls,.xlsx,.ppt,.pptx,.json,.md,image/*" onChange={(e) => setAttachment(e.target.files?.[0] ?? null)} />
      <input ref={audioInput} className="hidden-file-input" type="file" accept="audio/*" onChange={(e) => { const picked = e.target.files?.[0]; e.target.value = ""; if (picked) void transcribeAudio(picked, picked.name || "audio.webm"); }} />
      <section className="main-content">
        {activeView === "User" || activeView === "Referral" ? <section className="account-workspace"><h1>{activeView === "Referral" ? "Referral" : "User account"}</h1><p>{accountEmail || "Sign in to your Xedrion AI account."}</p>{activeView === "Referral" && <p>Your referral tools will appear here when your referral programme is enabled.</p>}{!accountEmail ? <button className="plugin-refresh" onClick={() => setAuthDialogOpen(true)}>Sign in or create account</button> : <button className="plugin-refresh" onClick={() => void signOutXedrion()}>Sign out</button>}</section> : activeView === "Plug-in" ? <section className="plugin-workspace">
          {/* <div className="plugin-heading"><div><span className="plugin-eyebrow">XEDRION CONNECT</span><h1>Plugin marketplace</h1><p>Connect MCP-compatible tools to your Xedrion workspace. Each connection belongs to your signed-in account.</p></div><button type="button" className="plugin-refresh" onClick={() => void loadPlugins()} disabled={pluginBusy}>Refresh</button></div> */}
          <div className="plugin-heading"><div><span className="plugin-eyebrow">XEDRION CONNECT</span><h1>Plugin marketplace</h1><p>Connect apps and tools to your Xedrion workspace. Your connections are private to your account.</p></div><button type="button" className="plugin-refresh" onClick={() => { void loadPlugins(); void loadGithub(); if (hasAccount) void loadProviderConnections(); }} disabled={pluginBusy || !hasAccount}>Refresh</button></div>
          {!hasAccount && <div className="plugin-notice plugin-signin-prompt" role="status"><span>Sign in to add plugins and connect GitHub, Google Workspace and Figma.</span> <button type="button" className="plugin-refresh" onClick={() => setAuthDialogOpen(true)}>Sign in</button></div>}
          {pluginError && <div className="notice error"><p>{pluginError}</p></div>}
          {pluginNotice && <div className="plugin-notice" role="status">{pluginNotice}</div>}
          <div className="plugin-layout">
            <section className="plugin-panel">
              {/* <h2>Add a custom MCP plugin</h2> */}
              <h2>Add a custom plugin</h2>
              {/* <p>Enter the public HTTPS endpoint of an MCP server you trust. Xedrion will initialize the connection and discover its available tools.</p> */}
              <p>Paste the web address of an MCP (Model Context Protocol) server you trust. Xedrion will connect to it and list the tools it offers. You can find this address in the tool provider&apos;s documentation; it often ends in <code>/mcp</code>.</p>
              <form className="plugin-connect-form" onSubmit={(event) => void connectPlugin(event)}>
                <label>Plugin name <input value={pluginName} onChange={(event) => setPluginName(event.target.value)} placeholder="e.g. My workspace tools" maxLength={100} /></label>
                {/* <label>MCP server URL <input type="url" required value={pluginUrl} onChange={(event) => setPluginUrl(event.target.value)} placeholder="https://your-mcp-server.example/mcp" /></label> */}
                <label>Server address <input type="url" required value={pluginUrl} onChange={(event) => setPluginUrl(event.target.value)} placeholder="https://example.com/mcp" /></label>
                <button type="submit" disabled={pluginBusy || !pluginUrl.trim()}>{pluginBusy ? "Connecting…" : "Connect and discover tools"}</button>
              </form>
              {/* <small className="plugin-security-note">HTTPS only. Local/private hosts and redirects are blocked. Only connect servers you trust.</small> */}
              <small className="plugin-security-note">Only secure (https://) addresses on the public internet are supported. Only connect servers you trust: a plugin receives whatever you send to its tools.</small>
            </section>
            <section className="plugin-panel">
              {/* <div className="plugin-panel-title"><h2>Your plugins</h2><span>{plugins.length} connected / saved</span></div> */}
              <div className="plugin-panel-title"><h2>Your plugins</h2><span>{plugins.filter((item) => item.status === "connected").length} active · {plugins.length} saved</span></div>
              {pluginBusy && plugins.length === 0 ? <p className="plugin-empty">Loading your plugins…</p> : plugins.length === 0 ? /* <p className="plugin-empty">No plugins yet. Add an MCP server to get started.</p> */ <p className="plugin-empty">{hasAccount ? "No plugins yet. Add a server address to get started." : "Sign in to see your plugins."}</p> :
                <div className="plugin-list">{plugins.map((plugin) => <article className="plugin-card" key={plugin.id}>
                  {/* <div className="plugin-card-top"><div><strong>{plugin.name}</strong><small>{plugin.server_url}</small></div><span className={plugin.status === "connected" ? "plugin-status connected" : "plugin-status"}>{plugin.status}</span></div> */}
                  <div className="plugin-card-top"><div><strong>{plugin.name}</strong><small>{plugin.server_url}</small></div><span className={plugin.status === "connected" ? "plugin-status connected" : "plugin-status"}>{PLUGIN_STATUS_LABELS[plugin.status] || plugin.status}</span></div>
                  {/* <p>{plugin.description || "MCP integration"}</p> */}
                  <p>{plugin.description || "Custom plugin"}</p>
                  <div className="plugin-card-bottom"><span>{plugin.tools?.length || 0} tools discovered</span><div><button type="button" onClick={() => { setSelectedPluginId(plugin.id); setSelectedPluginTool(plugin.tools?.[0]?.name || ""); setPluginToolResult(""); setPluginNotice("Plugin tools are ready to use."); }} disabled={!plugin.tools?.length}>View tools</button><button type="button" onClick={() => void changePluginStatus(plugin)} disabled={pluginBusy}>{plugin.status === "disabled" ? "Enable" : "Disable"}</button><button type="button" className="plugin-remove" onClick={() => void removePlugin(plugin)} disabled={pluginBusy}>Remove</button></div></div>
                  {selectedPluginId === plugin.id && plugin.tools?.length > 0 && <div className="plugin-tool-list"><strong>Available tools</strong>{plugin.tools.map((tool) => <button type="button" key={tool.name} onClick={() => setSelectedPluginTool(tool.name)} className={selectedPluginTool === tool.name ? "active" : ""}>{tool.name}<small>{tool.description || "No description supplied"}</small></button>)}</div>}
                </article>)}</div>}
            </section>
          </div>
          <section className="plugin-panel plugin-runner">
            <h2>Run a plugin tool</h2>
            {/* <p>Choose one of your connected plugins, select a discovered tool, and provide its arguments as JSON. Review the action before running it.</p> */}
            <p>Pick one of your active plugins and a tool, fill in its inputs, then run it. You&apos;ll be asked to confirm before anything is sent.</p>
            {hasAccount && !plugins.some((item) => item.status === "connected") && <p className="plugin-empty">Add or enable a plugin above to run its tools.</p>}
            <form className="plugin-connect-form" onSubmit={(event) => void executePluginTool(event)}>
              <label>Connected plugin <select value={selectedPluginId} onChange={(event) => { setSelectedPluginId(event.target.value); const found = plugins.find((item) => item.id === event.target.value); setSelectedPluginTool(found?.tools?.[0]?.name || ""); }}><option value="">Select a plugin</option>{plugins.filter((item) => item.status === "connected").map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
              <label>Tool <select value={selectedPluginTool} onChange={(event) => setSelectedPluginTool(event.target.value)}><option value="">Select a tool</option>{(plugins.find((item) => item.id === selectedPluginId)?.tools || []).map((tool) => <option key={tool.name} value={tool.name}>{tool.name}</option>)}</select></label>
              {/* <label>Arguments (JSON) <textarea rows={5} value={pluginArguments} onChange={(event) => setPluginArguments(event.target.value)} spellCheck={false} /></label> */}
              {(() => { const tool = plugins.find((item) => item.id === selectedPluginId)?.tools?.find((item) => item.name === selectedPluginTool); return tool?.description ? <small className="plugin-security-note">{tool.description}</small> : null; })()}
              <label>Tool inputs (JSON) <textarea rows={5} value={pluginArguments} onChange={(event) => setPluginArguments(event.target.value)} spellCheck={false} /></label>
              {selectedPluginTool && <small className="plugin-security-note">Pre-filled with the fields this tool accepts. Replace the empty values before running.</small>}
              <button type="submit" disabled={pluginBusy || !selectedPluginId || !selectedPluginTool}>{pluginBusy ? "Running…" : "Run tool"}</button>
            </form>
            {pluginToolResult && <pre className="plugin-tool-result">{pluginToolResult}</pre>}
          </section>
          <section className="plugin-panel plugin-catalog">
            <div className="github-integration-heading"><div><h2>GitHub</h2></div>{githubConnected && githubAccount?.avatarUrl && <img src={githubAccount.avatarUrl} alt="" />}</div>
            {!githubConfigured ? /* <div className="github-setup-notice"><strong>GitHub setup required</strong><p>The GitHub OAuth application and secure token-encryption key must be configured by the Xedruo deployment administrator before users can connect.</p></div> */ <div className="github-setup-notice"><strong>GitHub is temporarily unavailable</strong><p>Connecting GitHub isn&apos;t available right now. Please check back later.</p></div> :
              githubConnected ? <div className="github-connected-panel">
                <div className="github-account-row"><span className="plugin-status connected">Connected</span><strong>@{githubAccount?.login || "GitHub account"}</strong><button type="button" className="plugin-refresh" onClick={() => void loadGithub()} disabled={githubBusy}>Refresh repositories</button><button type="button" className="plugin-remove-button" onClick={() => void disconnectGithub()} disabled={githubBusy}>Disconnect</button></div>
                <div className="github-repository-list"><div className="plugin-panel-title"><strong>Your repositories</strong><span>{githubRepos.length} shown</span></div>
                  {githubBusy && githubRepos.length === 0 ? <p className="plugin-empty">Loading repositories…</p> : githubRepos.length === 0 ? <p className="plugin-empty">No repositories were returned for this GitHub account.</p> :
                    githubRepos.map((repo) => <article className="github-repository-card" key={repo.id}><div><strong>{repo.full_name}</strong><span className={repo.private ? "github-private-label" : "github-public-label"}>{repo.private ? "Private" : "Public"}</span><p>{repo.description || "No description provided."}</p><small>{repo.language || "Language not specified"} · Default branch: {repo.default_branch}</small></div><a href={repo.html_url} target="_blank" rel="noreferrer">Open repository ↗</a></article>)}
                </div>
              </div> :
              <div className="github-connect-cta"><button type="button" onClick={() => { if (!hasAccount) { setAuthDialogOpen(true); return; } window.location.assign("/api/plugins/github/connect"); }} disabled={githubBusy}>{githubBusy ? "Checking…" : "Connect GitHub"}</button></div>}
          </section>
          <section className="plugin-panel plugin-catalog">
            <h2>Google Workspace and Figma</h2>
            {providerError && <div className="notice error"><p>{providerError}</p></div>}
            <article className="plugin-card">
              <div className="plugin-card-top">
                <div><strong>Google Workspace</strong><small>Drive, Docs, Gmail and Calendar</small></div>
                {/* <span className={providerConnections.google ? "plugin-status connected" : "plugin-status"}>{providerConnections.google ? "connected" : providerReadiness.google.ready ? "not connected" : "setup required"}</span> */}
                <span className={providerConnections.google ? "plugin-status connected" : "plugin-status"}>{providerConnections.google ? "connected" : providerReadiness.google.ready || !hasAccount || providerBusy ? "not connected" : "unavailable"}</span>
              </div>
              {providerConnections.google && <p>Connected as {providerConnections.google.display_name}</p>}
              <div className="plugin-card-bottom">
                {providerConnections.google && <span>Read-only access</span>}
                <div>{!providerConnections.google
                  ? <button type="button" onClick={() => { if (!hasAccount) { setAuthDialogOpen(true); return; } window.location.assign("/api/integrations/google/oauth/start"); }} disabled={/* providerBusy || !hasAccount || !providerReadiness.google.ready */ providerBusy || (hasAccount && !providerReadiness.google.ready)}>Connect Google</button>
                  : <button type="button" className="plugin-remove" onClick={() => void disconnectProvider("google")} disabled={providerBusy}>Disconnect</button>}</div>
              </div>
              {/* {!providerReadiness.google.ready && <small className="plugin-security-note">Admin setup required: {providerReadiness.google.missing.join(", ")}</small>} */}
              {hasAccount && !providerBusy && !providerReadiness.google.ready && <small className="plugin-security-note">Google Workspace is temporarily unavailable. Please check back later.</small>}
              {providerConnections.google && <div className="plugin-tool-list">
                <strong>Google services</strong>
                <div className="plugin-card-bottom"><div>{(["drive", "docs", "gmail", "calendar"] as const).map((kind) => <button type="button" key={kind} onClick={() => void loadGoogleResource(kind)} disabled={googleLoading}>{kind === "drive" ? "Drive" : kind === "docs" ? "Docs" : kind === "gmail" ? "Gmail" : "Calendar"}</button>)}</div></div>
                {googleLoading && <p>Loading {googleKind}…</p>}
                {googleItems.length > 0 && <div className="plugin-tool-result">{googleItems.map((item, index) => <div key={String(item.id || index)}>
                  <strong>{String(item.name || item.subject || item.summary || "Google item")}</strong>
                  <small>{String(item.snippet || item.from || item.modifiedTime || item.start || "")}</small>
                  {typeof item.webViewLink === "string" && <a href={item.webViewLink} target="_blank" rel="noreferrer">Open</a>}
                  {typeof item.htmlLink === "string" && <a href={item.htmlLink} target="_blank" rel="noreferrer">Open</a>}
                </div>)}</div>}
                {googleItems.length === 0 && !googleLoading && <p className="plugin-empty">Choose a service to load your latest items.</p>}
              </div>}
            </article>
            <article className="plugin-card">
              <div className="plugin-card-top">
                <div><strong>Figma</strong><small>Design file metadata, pages and components</small></div>
                {/* <span className={providerConnections.figma ? "plugin-status connected" : "plugin-status"}>{providerConnections.figma ? "connected" : providerReadiness.figma.ready ? "not connected" : "setup required"}</span> */}
                <span className={providerConnections.figma ? "plugin-status connected" : "plugin-status"}>{providerConnections.figma ? "connected" : providerReadiness.figma.ready || !hasAccount || providerBusy ? "not connected" : "unavailable"}</span>
              </div>
              {providerConnections.figma && <p>Connected as {providerConnections.figma.display_name}</p>}
              <div className="plugin-card-bottom">
                {providerConnections.figma && <span>File inspection enabled</span>}
                <div>{!providerConnections.figma
                  ? <button type="button" onClick={() => { if (!hasAccount) { setAuthDialogOpen(true); return; } window.location.assign("/api/integrations/figma/oauth/start"); }} disabled={/* providerBusy || !hasAccount || !providerReadiness.figma.ready */ providerBusy || (hasAccount && !providerReadiness.figma.ready)}>Connect Figma</button>
                  : <button type="button" className="plugin-remove" onClick={() => void disconnectProvider("figma")} disabled={providerBusy}>Disconnect</button>}</div>
              </div>
              {/* {!providerReadiness.figma.ready && <small className="plugin-security-note">Admin setup required: {providerReadiness.figma.missing.join(", ")}</small>} */}
              {hasAccount && !providerBusy && !providerReadiness.figma.ready && <small className="plugin-security-note">Figma is temporarily unavailable. Please check back later.</small>}
              {providerConnections.figma && <div className="plugin-tool-list">
                <form className="plugin-connect-form" onSubmit={(event) => void loadFigmaFile(event)}>
                  <input aria-label="Figma file URL" value={figmaFileUrl} onChange={(event) => setFigmaFileUrl(event.target.value)} placeholder="Paste a Figma design or file URL" />
                  <button type="submit" disabled={figmaLoading || !figmaFileUrl.trim()}>{figmaLoading ? "Loading…" : "Load file"}</button>
                </form>
                {figmaFile && <div className="plugin-tool-result">
                  <strong>{figmaFile.name}</strong>
                  <small>{figmaFile.editorType || "Figma file"} · {figmaFile.pages.length} pages · {figmaFile.componentsCount} components · {figmaFile.stylesCount} styles</small>
                  {figmaFile.lastModified && <small>Last modified: {new Date(figmaFile.lastModified).toLocaleString()}</small>}
                  <a href={figmaFile.url} target="_blank" rel="noreferrer">Open design in Figma</a>
                  {figmaFile.pages.map((item) => <div key={item.id}><strong>{item.name}</strong><small>{item.childCount} top-level layers</small></div>)}
                </div>}
              </div>}
            </article>
            {!hasAccount && <small className="plugin-security-note">Sign in to Xedrion before connecting external services.</small>}
          </section>
          <CareersPluginCard hasAccount={hasAccount} onSignIn={() => setAuthDialogOpen(true)} />
        </section> : <>


        {!bannerDismissed && messages.length === 0 && <div className="xedrion-ad-banner" role="complementary" aria-label="Sponsored placement">
          <div><span className="ad-label">Sponsored</span><strong>Support free AI search</strong><p>Explore partner offers while keeping your AI chat available.</p></div>
          <button type="button" onClick={dismissAdBanner} aria-label="Dismiss sponsored banner">×</button>
        </div>}
        {authError && <div className="notice error"><p>{authError}</p></div>}
        <form className="composer" onSubmit={(e) => { e.preventDefault(); submitComposer(); }}>
          <label className="sr-only" htmlFor="query">Message</label>
          <textarea id="query" rows={2} value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (!loading && !toolLoading) void submitComposer(); } }} placeholder={toolMode === "image" ? "Describe the image to generate..." : toolMode === "video" ? "Describe the video to create..." : toolMode === "file" ? "Enter the document content or spreadsheet rows..." : "Ask anything..."} />
          <div className="composer-bottom">
            <div className="composer-tools attachment-tools">
              <div className="attachment-anchor">
                <button type="button" className="plus-button" aria-label="Add attachment" aria-haspopup="menu" aria-controls="attachment-menu" aria-expanded={attachmentMenuOpen} onClick={() => setAttachmentMenuOpen((open) => !open)}>＋</button>
                {attachmentMenuOpen && <div id="attachment-menu" className="attachment-menu" role="menu">
                  <button type="button" role="menuitem" onClick={() => { setAttachmentMenuOpen(false); cameraInput.current?.click(); }}> <span>◉</span> Upload from camera</button>
                  <button type="button" role="menuitem" onClick={() => { setAttachmentMenuOpen(false); photoInput.current?.click(); }}><span>▧</span> Photo</button>
                  <button type="button" role="menuitem" onClick={() => { setAttachmentMenuOpen(false); fileInput.current?.click(); }}><span>▤</span> File</button>
                  <button type="button" role="menuitem" onClick={() => { setAttachmentMenuOpen(false); audioInput.current?.click(); }}><span>♪</span> Audio</button>
                </div>}
              </div>
              <button type="button" className="plus-button" aria-label={recording ? "Stop recording" : "Record voice message"} title={recording ? "Stop recording" : "Record voice message"} onClick={() => { if (recording) stopRecording(); else void startRecording(); }} disabled={!recording && (loading || toolLoading || transcribing || handsFree)} style={recording ? { background: "#d93025", color: "#ffffff" } : undefined}>{recording ? "■" : "🎤"}</button>
              <button type="button" className="plus-button" aria-label={handsFree ? "Turn off hands-free mode" : "Start hands-free mode"} title={handsFree ? (handsFreeStage === "listening" ? "Tap to send what you said" : "Tap to turn off hands-free mode") : "Hands-free mode: talk and hear the answer"} onClick={toggleHandsFree} disabled={!handsFree && (recording || transcribing || loading || toolLoading)} style={handsFree ? { background: "#1a73e8", color: "#ffffff" } : undefined}>{handsFree ? "■" : "🎧"}</button>
              {recording && <small role="status">Recording… tap ■ to stop</small>}
              {transcribing && <small role="status">Transcribing…</small>}
              {handsFree && <small role="status">{handsFreeStage === "listening" ? "Listening… tap ■ to send" : handsFreeStage === "transcribing" ? "Transcribing…" : handsFreeStage === "thinking" ? "Thinking…" : handsFreeStage === "speaking" ? "Speaking… tap ■ to stop" : "Hands-free on"}</small>}
            </div>
            {toolMode === "file" && <div className="file-options"><input aria-label="File title" value={fileTitle} onChange={(e) => setFileTitle(e.target.value)} placeholder="File title" /><select aria-label="File format" value={fileFormat} onChange={(e) => setFileFormat(e.target.value as FileFormat)}><option value="pdf">PDF</option><option value="xlsx">Excel (.xlsx)</option><option value="docx">Word (.docx)</option><option value="pptx">PowerPoint (.pptx)</option><option value="csv">CSV</option><option value="txt">TXT</option><option value="md">Markdown</option><option value="json">JSON</option></select></div>}<button className="send-button" type="button" onClick={() => { if (toolMode === "search" || toolMode === "image") void submitComposer(); else void runMediaTool(); }} disabled={(!query.trim() && !attachment) || loading || toolLoading} aria-label={toolMode === "search" ? "Send message" : "Generate"}>{loading || toolLoading ? <span className="spinner" /> : <span>↑</span>}</button>
          </div>
          {attachment && <div className="attachment-chip">{attachmentPreview ? <img src={attachmentPreview} alt="Attached picture preview" style={{ width: "40px", height: "40px", objectFit: "cover", borderRadius: "6px" }} /> : <span>📎</span>}<span>{attachment.name}</span><button type="button" aria-label="Remove attachment" onClick={() => setAttachment(null)}>×</button></div>}
        </form>

        {toolError && <div className="notice error"><strong>Tool could not finish</strong><p>{toolError}</p></div>}
        {generatedVideo && <div className="generated-media"><video controls playsInline src={generatedVideo} /><a className="tool-button" href={generatedVideo} target="_blank" rel="noreferrer" download>Open / download video</a></div>}
        <section className="results" aria-live="polite">
          {error && <div className="notice error"><strong>Search did not finish</strong><p>{error}</p><button className="retry-button" onClick={() => void search()}>Try again</button></div>}
          {messages.map((message, index) => {
            const userQuestionNumber = message.role === "user"
              ? messages.slice(0, index + 1).filter((item) => item.role === "user").length
              : 0;
            const showConversationAd = message.role === "user" && userQuestionNumber > 0 && userQuestionNumber % 6 === 0;
            const previousUserPrompt = message.role === "assistant" ? [...messages.slice(0, index)].reverse().find((item) => item.role === "user")?.content || "" : "";
            const documentResponse = message.role === "assistant" && message.content.length > 500 && (Boolean(message.responseMode && message.responseMode !== "normal" && message.responseMode !== "code") || /\b(essay|article|report|proposal|business plan|research paper|formal letter|application letter|speech|memo|assignment|write-up)\b/i.test(previousUserPrompt));
            return <div className="response-wrap" key={index}>
            {message.role === "user" ? <><div className="user-question">{message.imageUrl && <img src={message.imageUrl} alt="Picture you attached" style={{ display: "block", maxWidth: "240px", maxHeight: "240px", borderRadius: "8px", marginBottom: "6px" }} />}<p>{message.content}</p></div></> :
            <div className="assistant-response"><div className="response-body"><div className="answer-text">{renderAnswer(message.content, documentResponse, () => void copyAnswer(message.content), message.responseMode === "code" || /\b(code|coding|debug|program|typescript|javascript|python|sql|function|script|repository)\b/i.test(previousUserPrompt))}</div>{message.imageUrl && <div className="generated-media"><img src={message.imageUrl} alt="Image generated by Xedrion AI" /><a className="tool-button" href={message.imageUrl} download="xedrion-image.png">Download image</a></div>}{message.downloadUrl && <div className="generated-media"><a className="tool-button" href={message.downloadUrl} download={message.downloadName || "xedrion-analysis.xlsx"}>Download generated file</a></div>}{message.careers && <CareersChatCards cards={message.careers} />}              <div className="response-actions"><button onClick={() => void copyAnswer(message.content, message.responseMode === "code" || /\b(code|coding|debug|program|typescript|javascript|python|sql|function|script|repository)\b/i.test(previousUserPrompt))} title="Copy answer text">Copy</button><button type="button" onClick={() => speakAnswer(message.content, index)} title="Read this answer aloud">{speakingIndex === index ? "■ Stop" : "🔊 Listen"}</button><select aria-label="Voice for spoken answers" title="Choose a voice" value={voiceId} onChange={(event) => chooseVoice(event.target.value)}>{VOICE_OPTIONS.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}</select>{message.feedbackStatus === "helpful" || message.feedbackStatus === "needs_work" ? <span aria-live="polite">Feedback saved</span> : <><button type="button" onClick={() => void sendFeedback(index, "helpful")} disabled={message.feedbackStatus === "saving"} title="This answer was helpful">👍 Helpful</button><button type="button" onClick={() => { setFeedbackForIndex(feedbackForIndex === index ? null : index); setFeedbackReason("incorrect"); setFeedbackComment(""); }} disabled={message.feedbackStatus === "saving"} title="Tell us what went wrong">👎</button></>}</div>{feedbackForIndex === index && <form className="feedback-panel" onSubmit={(event) => { event.preventDefault(); void sendFeedback(index, "needs_work", feedbackComment); }}><strong>What went wrong?</strong><label><input type="radio" name={"feedback-reason-" + index} value="incorrect" checked={feedbackReason === "incorrect"} onChange={() => setFeedbackReason("incorrect")} /> Incorrect answer</label><label><input type="radio" name={"feedback-reason-" + index} value="outdated" checked={feedbackReason === "outdated"} onChange={() => setFeedbackReason("outdated")} /> Outdated information</label><label><input type="radio" name={"feedback-reason-" + index} value="did_not_follow_instructions" checked={feedbackReason === "did_not_follow_instructions"} onChange={() => setFeedbackReason("did_not_follow_instructions")} /> Didn’t follow my instructions</label><label><input type="radio" name={"feedback-reason-" + index} value="poorly_formatted" checked={feedbackReason === "poorly_formatted"} onChange={() => setFeedbackReason("poorly_formatted")} /> Poorly formatted or unclear</label><label><input type="radio" name={"feedback-reason-" + index} value="other" checked={feedbackReason === "other"} onChange={() => setFeedbackReason("other")} /> Other</label><textarea value={feedbackComment} onChange={(event) => setFeedbackComment(event.target.value)} rows={2} maxLength={2000} placeholder="Add details (optional)" /><div><button type="button" onClick={() => setFeedbackForIndex(null)}>Cancel</button><button type="submit">Send feedback</button></div></form>}
            </div></div>}
          </div>;
          })}
          {(loading || toolLoading) && <div className="response-wrap pending-response"><div className="assistant-response"><div className="answer-text"><span className="spinner" /> {toolLoading ? (toolMode === "image" ? "Creating one image from your request…" : toolMode === "video" ? "Creating your video…" : "Preparing your file…") : "Searching and thinking…"} {toolLoading && <button className="retry-button" type="button" onClick={() => { mediaAbortRef.current?.abort(); mediaAbortRef.current = null; setToolLoading(false); setToolMode("search"); setToolError(""); }}>Stop</button>}</div></div></div>}
          <div ref={resultsEndRef} />

        </section>
        </>}
      </section>
      {showVideoGate && <div className="ad-gate-backdrop" role="dialog" aria-modal="true" aria-labelledby="ad-gate-title">
        <section className="ad-gate">
          <button className="ad-gate-close" type="button" onClick={() => setShowVideoGate(false)} aria-label="Close ad">×</button>
          <span className="ad-label">Sponsored video</span>
          <h2 id="ad-gate-title">Watch ads to continue</h2>
          <p>Help support free access to Xedrion AI. This prompt closes automatically in {gateCountdown} seconds.</p>
          {/* <div className="ad-video-placeholder"><span aria-hidden="true">▶</span><strong>Video ad placement</strong><small>Connect approved video inventory to show a real ad here.</small></div> */}
          <div className="ad-video-placeholder"><span aria-hidden="true">▶</span><strong>Sponsored content</strong><small>Thanks for supporting free access to Xedrion AI.</small></div>
          <button className="ad-gate-continue" type="button" onClick={continueAfterAd}>Watch ad to continue</button>
          <button className="ad-gate-skip" type="button" onClick={() => setShowVideoGate(false)}>Continue to AI</button>
        </section>
      </div>}
      <XedrionAuthDialog
        open={authDialogOpen}
        initialMode={accountNotFoundNotice ? "sign-up" : "sign-in"}
        onClose={() => setAuthDialogOpen(false)}
        errorMessage={authError}
        onAuthenticated={() => {
          setAuthDialogOpen(false);
          setAuthError("");
          void syncAccount();
        }}
      />
      {accountNotFoundNotice && !authDialogOpen && <aside className="auth-result-toast" role="alert" aria-live="polite">
        <span className="auth-result-message">Account not found.</span>
        <button type="button" className="auth-result-create" onClick={() => { setAuthError(""); setAuthDialogOpen(true); }}>Create account</button>
        <button type="button" className="auth-result-dismiss" aria-label="Dismiss notification" onClick={() => setAccountNotFoundNotice(false)}>×</button>
      </aside>}
      <footer className="footer">Xedrion can make mistakes. Check important information.</footer>
    </main>
  );
}