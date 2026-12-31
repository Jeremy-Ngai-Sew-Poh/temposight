import express from "express";
import path from "path";
import dotenv from "dotenv";
import { GoogleGenAI } from "@google/genai";
import { createServer as createViteServer } from "vite";

dotenv.config();

const app = express();
const PORT = 3000;

// Enforce a 30mb JSON envelope (accommodates two 10 MB files base64-encoded + metadata)
app.use(express.json({ limit: "30mb" }));

// Clean HTTP 413 JSON response when Express rejects an oversized request body
app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err?.type === "entity.too.large" || err?.status === 413 || err?.statusCode === 413) {
    return res.status(413).json({
      error: "Uploaded files are too large. Maximum allowed size is 10 MB per file.",
    });
  }
  next(err);
});

const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB max per image or audio file
const INLINE_IMAGE_MAX_BYTES = 1 * 1024 * 1024; // Inline images <= 1 MB; upload larger via Files API
const INLINE_AUDIO_MAX_BYTES = 512 * 1024; // Inline audio <= 512 KB; upload larger via Files API
const INLINE_FALLBACK_MAX_BYTES = 2 * 1024 * 1024; // Only fall back to inline base64 if <= 2 MB
const REMOTE_FETCH_TIMEOUT_MS = 15_000;
const REMOTE_CACHE_TTL_MS = 15 * 60 * 1000;
const REMOTE_CACHE_MAX_ENTRIES = 12;
const GEMINI_FILE_CACHE_TTL_MS = 40 * 60 * 1000;
const GEMINI_FILE_CACHE_MAX_ENTRIES = 12;
const GEMINI_FILE_POLL_INTERVAL_MS = 800;
const GEMINI_FILE_MAX_WAIT_MS = 25_000;
const PRIMARY_FIRST_TOKEN_TIMEOUT_MS = 60_000;
const PRIMARY_TOTAL_TIMEOUT_MS = 120_000;
const FALLBACK_FIRST_TOKEN_TIMEOUT_MS = 25_000;
const FALLBACK_TOTAL_TIMEOUT_MS = 60_000;
const SSE_HEARTBEAT_MS = 8_000;

const PRIMARY_MODEL = "gemini-helium";
const FALLBACK_MODEL = "gemini-3.5-flash-lite";

class PayloadTooLargeError extends Error {
  status = 413;
  constructor(message: string) {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

interface CachedAsset {
  base64: string;
  bytes: number;
  expiresAt: number;
}

const remoteAssetCache = new Map<string, CachedAsset>();

function normalizeAssetUrl(inputStr: string): string {
  let targetUrl = inputStr.trim();
  if (targetUrl.includes("github.com") && targetUrl.includes("/blob/")) {
    targetUrl = targetUrl
      .replace("https://github.com/", "https://raw.githubusercontent.com/")
      .replace("/blob/", "/");
  }
  return targetUrl;
}

function isRemoteUrl(inputStr: string): boolean {
  const normalized = normalizeAssetUrl(inputStr);
  return normalized.startsWith("http://") || normalized.startsWith("https://");
}

function extractRawBase64(inputStr: string): string {
  const base64Marker = ";base64,";
  if (inputStr.includes(base64Marker)) {
    return inputStr.split(base64Marker)[1];
  }
  const commaIndex = inputStr.indexOf(",");
  if (commaIndex !== -1 && inputStr.startsWith("data:")) {
    return inputStr.substring(commaIndex + 1);
  }
  return inputStr;
}

function estimateBase64Bytes(base64Str: string): number {
  const cleaned = base64Str.trim();
  if (!cleaned) return 0;
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

function sanitizeMimeType(mimeStr: string): string {
  if (!mimeStr) return "";
  let currentMime = mimeStr;
  if (mimeStr.startsWith("data:")) {
    const semiIndex = mimeStr.indexOf(";");
    if (semiIndex !== -1) {
      currentMime = mimeStr.substring(5, semiIndex);
    } else {
      const commaIndex = mimeStr.indexOf(",");
      if (commaIndex !== -1) {
        currentMime = mimeStr.substring(5, commaIndex);
      }
    }
  }
  return currentMime.split(";")[0].trim();
}

function pruneRemoteCache(): void {
  const now = Date.now();
  for (const [key, entry] of remoteAssetCache.entries()) {
    if (entry.expiresAt <= now) {
      remoteAssetCache.delete(key);
    }
  }
  while (remoteAssetCache.size >= REMOTE_CACHE_MAX_ENTRIES) {
    const oldestKey = remoteAssetCache.keys().next().value;
    if (oldestKey === undefined) break;
    remoteAssetCache.delete(oldestKey);
  }
}

async function resolveBase64(
  inputStr: string,
  label: string,
  parentSignal?: AbortSignal
): Promise<{ base64: string; bytes: number }> {
  if (!inputStr) return { base64: "", bytes: 0 };

  const normalized = normalizeAssetUrl(inputStr);
  if (normalized.startsWith("http://") || normalized.startsWith("https://")) {
    const cached = remoteAssetCache.get(normalized);
    if (cached && cached.expiresAt > Date.now()) {
      // Refresh LRU position
      remoteAssetCache.delete(normalized);
      remoteAssetCache.set(normalized, cached);
      return { base64: cached.base64, bytes: cached.bytes };
    }

    const fetchController = new AbortController();
    const timeoutId = setTimeout(() => fetchController.abort(), REMOTE_FETCH_TIMEOUT_MS);
    const onParentAbort = () => fetchController.abort();
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });

    try {
      const fetchRes = await fetch(normalized, { signal: fetchController.signal });
      if (!fetchRes.ok) {
        throw new Error(`Failed to fetch remote ${label} (HTTP ${fetchRes.status}).`);
      }

      const contentLengthHeader = fetchRes.headers.get("content-length");
      if (contentLengthHeader) {
        const declaredSize = parseInt(contentLengthHeader, 10);
        if (!Number.isNaN(declaredSize) && declaredSize > MAX_FILE_BYTES) {
          throw new PayloadTooLargeError(
            `The ${label} file exceeds the 10 MB maximum size limit (${(declaredSize / (1024 * 1024)).toFixed(1)} MB).`
          );
        }
      }

      const arrayBuf = await fetchRes.arrayBuffer();
      if (arrayBuf.byteLength > MAX_FILE_BYTES) {
        throw new PayloadTooLargeError(
          `The ${label} file exceeds the 10 MB maximum size limit (${(arrayBuf.byteLength / (1024 * 1024)).toFixed(1)} MB).`
        );
      }

      const base64 = Buffer.from(arrayBuf).toString("base64");
      pruneRemoteCache();
      remoteAssetCache.set(normalized, {
        base64,
        bytes: arrayBuf.byteLength,
        expiresAt: Date.now() + REMOTE_CACHE_TTL_MS,
      });

      return { base64, bytes: arrayBuf.byteLength };
    } catch (fetchErr: any) {
      if (fetchErr instanceof PayloadTooLargeError) {
        throw fetchErr;
      }
      if (parentSignal?.aborted) {
        throw new DOMException("Client aborted request", "AbortError");
      }
      if (fetchErr?.name === "AbortError") {
        throw new Error(`Timed out downloading the ${label} file. Please try again.`);
      }
      throw new Error(fetchErr?.message || `Failed to load remote ${label} file.`);
    } finally {
      clearTimeout(timeoutId);
      parentSignal?.removeEventListener("abort", onParentAbort);
    }
  }

  const rawBase64 = extractRawBase64(inputStr);
  const bytes = estimateBase64Bytes(rawBase64);
  if (bytes > MAX_FILE_BYTES) {
    throw new PayloadTooLargeError(
      `The ${label} file exceeds the 10 MB maximum size limit (${(bytes / (1024 * 1024)).toFixed(1)} MB).`
    );
  }
  return { base64: rawBase64, bytes };
}

interface CachedGeminiFile {
  uri: string;
  name: string;
  mimeType: string;
  expiresAt: number;
}

const geminiFileUriCache = new Map<string, CachedGeminiFile>();

function pruneGeminiFileCache(): void {
  const now = Date.now();
  for (const [key, entry] of geminiFileUriCache.entries()) {
    if (entry.expiresAt <= now) {
      geminiFileUriCache.delete(key);
    }
  }
  while (geminiFileUriCache.size >= GEMINI_FILE_CACHE_MAX_ENTRIES) {
    const oldestKey = geminiFileUriCache.keys().next().value;
    if (oldestKey === undefined) break;
    geminiFileUriCache.delete(oldestKey);
  }
}

async function uploadToGeminiFilesApi(
  client: GoogleGenAI,
  base64Data: string,
  mimeType: string,
  cacheKey: string | null,
  signal?: AbortSignal
): Promise<{ uri: string; name: string; mimeType: string; isTemporary: boolean }> {
  if (cacheKey) {
    const cached = geminiFileUriCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      geminiFileUriCache.delete(cacheKey);
      geminiFileUriCache.set(cacheKey, cached);
      return {
        uri: cached.uri,
        name: cached.name,
        mimeType: cached.mimeType,
        isTemporary: false,
      };
    }
  }

  const buffer = Buffer.from(base64Data, "base64");
  const blob = new Blob([buffer], { type: mimeType });

  const uploaded = await client.files.upload({
    file: blob,
    config: { mimeType },
  });

  if (!uploaded?.uri) {
    throw new Error("File upload succeeded but no file URI was returned.");
  }

  let fileState = uploaded.state;
  const fileName = uploaded.name || "";
  const deadline = Date.now() + GEMINI_FILE_MAX_WAIT_MS;

  while (fileState === "PROCESSING" && fileName) {
    if (signal?.aborted) {
      client.files.delete({ name: fileName }).catch(() => {});
      throw new DOMException("Client aborted request", "AbortError");
    }
    if (Date.now() > deadline) {
      client.files.delete({ name: fileName }).catch(() => {});
      throw new Error("Timed out preparing uploaded audio file for analysis.");
    }
    await new Promise((resolve) => setTimeout(resolve, GEMINI_FILE_POLL_INTERVAL_MS));
    const status = await client.files.get({ name: fileName });
    fileState = status?.state;
    if (fileState === "FAILED") {
      client.files.delete({ name: fileName }).catch(() => {});
      throw new Error("The analysis service could not process the uploaded media file.");
    }
  }

  const resolvedMime = uploaded.mimeType || mimeType;
  if (cacheKey && fileName) {
    pruneGeminiFileCache();
    geminiFileUriCache.set(cacheKey, {
      uri: uploaded.uri,
      name: fileName,
      mimeType: resolvedMime,
      expiresAt: Date.now() + GEMINI_FILE_CACHE_TTL_MS,
    });
    return {
      uri: uploaded.uri,
      name: fileName,
      mimeType: resolvedMime,
      isTemporary: false,
    };
  }

  return {
    uri: uploaded.uri,
    name: fileName,
    mimeType: resolvedMime,
    isTemporary: Boolean(fileName),
  };
}

function classifyAnalysisError(err: any): { message: string; retryable: boolean } {
  const raw = String(err?.message || err || "");
  const lower = raw.toLowerCase();
  const statusCode = err?.status ?? err?.statusCode;

  if (
    err instanceof PayloadTooLargeError ||
    statusCode === 413 ||
    err?.type === "entity.too.large" ||
    lower.includes("payload too large") ||
    lower.includes("request entity too large") ||
    /\b413\b/.test(raw)
  ) {
    const cleanMsg =
      err instanceof PayloadTooLargeError
        ? err.message
        : "The uploaded sheet music or audio file is too large for the analysis service. Please try a shorter or compressed audio clip (under 10 MB).";
    return {
      message: cleanMsg,
      retryable: false,
    };
  }
  if (lower.includes("api key") || lower.includes("permission") || statusCode === 403 || /\b403\b/.test(raw)) {
    return {
      message: "Analysis service authentication failed. Please check server configuration.",
      retryable: false,
    };
  }
  if (lower.includes("quota") || lower.includes("rate limit") || statusCode === 429 || /\b429\b/.test(raw)) {
    return {
      message: "The analysis service is temporarily busy due to high demand. Please try again in a moment.",
      retryable: true,
    };
  }
  if (lower.includes("timed out") || lower.includes("timeout") || lower.includes("stall")) {
    return {
      message: "The analysis took too long to respond. Try a shorter audio clip or click Try Again.",
      retryable: true,
    };
  }
  if (lower.includes("unsupported") || lower.includes("invalid") || statusCode === 400 || /\b400\b/.test(raw)) {
    return {
      message: "The uploaded image or audio format could not be processed. Please try PNG/JPG sheet music or MP3/WAV audio.",
      retryable: false,
    };
  }

  // Never leak raw HTML error pages from proxies into the UI
  if (lower.includes("<!doctype") || lower.includes("<html")) {
    return {
      message: "The analysis service returned an unexpected error. Please try again in a moment.",
      retryable: true,
    };
  }

  return {
    message: raw || "An error occurred during score analysis. Please try again.",
    retryable: true,
  };
}

// Initialize GoogleGenAI SDK safely
let ai: GoogleGenAI | null = null;
function getGeminiClient(): GoogleGenAI {
  if (!ai) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY environment variable is required");
    }
    ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
  }
  return ai;
}

// Diagnostic API Endpoint (SSE Streaming)
app.post("/api/analyze", async (req, res) => {
  const {
    image,
    mimeType,
    audio,
    audioMimeType,
    difficulty = "beginner",
    pieceTitle = "",
    composer = "",
    genre = "",
    expectedKey = "",
  } = req.body || {};

  if (!image || !mimeType || typeof image !== "string" || typeof mimeType !== "string") {
    return res.status(400).json({ error: "Missing image payload or mimeType." });
  }

  // Validate local (non-URL) payload sizes BEFORE flushing SSE headers so HTTP 413 can be returned cleanly
  if (!isRemoteUrl(image)) {
    const imgBytes = estimateBase64Bytes(extractRawBase64(image));
    if (imgBytes > MAX_FILE_BYTES) {
      return res.status(413).json({
        error: `The sheet music image exceeds the 10 MB maximum size limit (${(imgBytes / (1024 * 1024)).toFixed(1)} MB).`,
      });
    }
  }

  const hasAudio = Boolean(audio && audioMimeType && typeof audio === "string" && typeof audioMimeType === "string");
  if (hasAudio && !isRemoteUrl(audio)) {
    const audBytes = estimateBase64Bytes(extractRawBase64(audio));
    if (audBytes > MAX_FILE_BYTES) {
      return res.status(413).json({
        error: `The audio file exceeds the 10 MB maximum size limit (${(audBytes / (1024 * 1024)).toFixed(1)} MB).`,
      });
    }
  }

  // Establish SSE headers immediately to prevent reverse-proxy 504 idle timeouts
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  let clientAborted = false;
  const requestAbortController = new AbortController();

  // IMPORTANT: Listen to res.on("close"), NOT req.on("close") (which fires early in Node 18+ after POST body finishes)
  const onResClose = () => {
    if (!res.writableEnded) {
      clientAborted = true;
      requestAbortController.abort();
    }
  };
  res.on("close", onResClose);

  const sendEvent = (event: string, data: unknown) => {
    if (clientAborted || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const heartbeatTimer = setInterval(() => {
    if (clientAborted || res.writableEnded) return;
    res.write(": ping\n\n");
  }, SSE_HEARTBEAT_MS);

  const tempGeminiFileNames: string[] = [];
  const usedCachedFileKeys: string[] = [];
  let clientInstance: GoogleGenAI | null = null;

  try {
    const needsRemoteFetch = isRemoteUrl(image) || (hasAudio && isRemoteUrl(audio));
    if (needsRemoteFetch) {
      sendEvent("stage", {
        stage: "fetching",
        message: hasAudio
          ? "Loading sheet music & audio recording..."
          : "Loading sheet music notation...",
      });
    }

    const client = getGeminiClient();
    clientInstance = client;

    const imageCacheKey = isRemoteUrl(image) ? normalizeAssetUrl(image) : null;
    const { base64: cleanImageBase64, bytes: imageBytes } = await resolveBase64(
      image,
      "sheet music image",
      requestAbortController.signal
    );
    const cleanImageMime = sanitizeMimeType(mimeType);

    if (clientAborted) return;

    const input: any[] = [];

    if (imageBytes > INLINE_IMAGE_MAX_BYTES) {
      sendEvent("stage", {
        stage: "fetching",
        message: "Uploading sheet music for detailed analysis...",
      });
      try {
        const uploadedImage = await uploadToGeminiFilesApi(
          client,
          cleanImageBase64,
          cleanImageMime,
          imageCacheKey,
          requestAbortController.signal
        );
        if (uploadedImage.isTemporary && uploadedImage.name) {
          tempGeminiFileNames.push(uploadedImage.name);
        } else if (imageCacheKey) {
          usedCachedFileKeys.push(imageCacheKey);
        }
        input.push({
          type: "image",
          mime_type: uploadedImage.mimeType,
          uri: uploadedImage.uri,
        });
      } catch (uploadErr: any) {
        if (clientAborted || uploadErr?.name === "AbortError") return;
        if (imageBytes <= INLINE_FALLBACK_MAX_BYTES) {
          console.warn("Image Files API upload failed, falling back to inline base64:", uploadErr);
          input.push({
            type: "image",
            mime_type: cleanImageMime,
            data: cleanImageBase64,
          });
        } else {
          throw uploadErr;
        }
      }
    } else {
      input.push({
        type: "image",
        mime_type: cleanImageMime,
        data: cleanImageBase64,
      });
    }

    if (hasAudio) {
      const audioCacheKey = isRemoteUrl(audio) ? normalizeAssetUrl(audio) : null;
      const { base64: cleanAudioBase64, bytes: audioBytes } = await resolveBase64(
        audio,
        "audio",
        requestAbortController.signal
      );
      const cleanAudioMime = sanitizeMimeType(audioMimeType);
      if (cleanAudioBase64 && cleanAudioMime) {
        if (audioBytes > INLINE_AUDIO_MAX_BYTES) {
          sendEvent("stage", {
            stage: "fetching",
            message: "Uploading audio for detailed analysis...",
          });
          try {
            const uploadedAudio = await uploadToGeminiFilesApi(
              client,
              cleanAudioBase64,
              cleanAudioMime,
              audioCacheKey,
              requestAbortController.signal
            );
            if (uploadedAudio.isTemporary && uploadedAudio.name) {
              tempGeminiFileNames.push(uploadedAudio.name);
            } else if (audioCacheKey) {
              usedCachedFileKeys.push(audioCacheKey);
            }
            input.push({
              type: "audio",
              mime_type: uploadedAudio.mimeType,
              uri: uploadedAudio.uri,
            });
          } catch (uploadErr: any) {
            if (clientAborted || uploadErr?.name === "AbortError") return;
            if (audioBytes <= INLINE_FALLBACK_MAX_BYTES) {
              console.warn("Audio Files API upload failed, falling back to inline base64:", uploadErr);
              input.push({
                type: "audio",
                mime_type: cleanAudioMime,
                data: cleanAudioBase64,
              });
            } else {
              throw uploadErr;
            }
          }
        } else {
          input.push({
            type: "audio",
            mime_type: cleanAudioMime,
            data: cleanAudioBase64,
          });
        }
      }
    }

    if (clientAborted) return;

    // Compose prompt based on presence of audio recording
    const userPrompt = hasAudio
      ? `Listen intently to the uploaded audio clip note-by-note and compare every pitch, note, and rhythm directly back to the provided sheet music score segment${pieceTitle ? ` for "${pieceTitle}"` : ""}${expectedKey ? ` (Score Key: ${expectedKey})` : ""}.
CONDUCT AN ATTENTIVE NOTE-LEVEL PITCH AND ACCURACY AUDIT:
- Listen measure-by-measure for any wrong notes, flubbed pitches, missed notes, or incorrect chord tones played compared to the sheet music score. If any note was played wrong, explicitly pinpoint the measure number and the exact note mistake!
- Apply our genre-adapted evaluation standards (incorporating less strict tempo and fluency flexibility for pop songs/ballads like "Until I Found You", while maintaining stylistic metric balance for classical repertoire).
- Confirm key tonality adherence based on the visual score, but do NOT overlook individual note mistakes or wrong pitches.`
      : `Perform active sheet music diagnostics${pieceTitle ? ` for "${pieceTitle}"` : ""}${expectedKey ? ` (Score Key: ${expectedKey})` : ""} including key signature, main chord progressions with root chords and harmonic functions (e.g. I-IV-V, ii-V-I), technical trap doors, and practice instructions based strictly on the specified format guidelines for both classical and pop piano styles.`;

    input.push({ type: "text", text: userPrompt });

    const systemInstruction = `You are a precise, professional AI piano practice utility. The current user is performing at the **${difficulty.toUpperCase()}** difficulty level (Default is Beginner).
You must adjust your feedback, critique rigidity, precision standards, and vocabulary matching to this selected difficulty. Beginners should receive encouraging, readable, instructive explanations focusing on fundamental note layouts and simple subdivisions; intermediate players should receive a balance of accuracy, flow, and phrasing; advanced players should receive professional-tier, uncompromisingly precise feedback on micro-timing, hand articulation, physical geography, and advanced dynamic expression.

GENRE & REPERTOIRE ADAPTATION (CLASSICAL AND POP SONGS):
TempoSight is designed for BOTH Classical repertoire (e.g., Beethoven, Bach, Mozart, Chopin) AND Pop / Contemporary songs and ballads (e.g., Stephen Sanchez's "Until I Found You", modern pop piano arrangements, doo-wop ballads, contemporary lead sheets).
${pieceTitle ? `Target Piece / Uploaded Title: "${pieceTitle}"${composer ? ` by ${composer}` : ""}${genre ? ` [Genre: ${genre}]` : ""}.` : ""}
${expectedKey ? `Target Key Signature Ground Truth: ${expectedKey}.` : ""}

CRITICAL AUDIT: NOTE-LEVEL PITCH ACCURACY & WRONG NOTE DETECTION:
You must perform an attentive, meticulous note-by-note audit comparing the pitches heard in the performance against the written notes on the sheet music staff.
1. **ACTIVELY IDENTIFY WRONG NOTES & PITCH MISTAKES**:
   - If the player hits a wrong note, plays an incorrect pitch, flubs a note, hits an adjacent key, plays a wrong chord tone, or misses a note in the melody or accompaniment, YOU MUST DETECT AND REPORT IT!
   - Clearly state the **measure number** and the **exact note mistake** (e.g., "Wrong note in Measure 3: heard G4 played instead of the written E4", "In bar 2, beat 3, played D instead of F#", "Measure 5 melody pitch was flubbed: played C5 instead of B4").
2. **PENALIZE ACCURACY FOR NOTE MISTAKES**:
   - Do NOT award a generic high score for Accuracy if the player made a note mistake!
   - If there is an obvious wrong note or pitch error, deduct points from **Accuracy** (e.g., 4/10 to 6/10 for obvious note mistakes, 2/10 to 4/10 for multiple wrong notes).
   - Reflect the note error in the **Expert Rating** diagnostic summary sentence (e.g., "**wrong note in m. 3**", "**pitch mistake on beat 2**").
3. **DIFFERENCE BETWEEN KEY TONALITY AND NOTE MISTAKES**:
   - Key Signature tonality (in 'Key & Accidental') evaluates overall key observance.
   - **Accuracy** specifically audits individual note correctness, wrong pitches, and rhythm subdivisions. Never overlook or excuse wrong notes—point out the mistake constructively so the user knows what to practice!

CRITICAL GROUNDING FOR KEY SIGNATURE (AVOID FALSE ACCIDENTAL OR KEY ERRORS):
1. **THE SHEET MUSIC IS THE AUTHORITATIVE VISUAL GROUND TRUTH**:
   The score's key signature (identified visually in '# The Musical Blueprint'${expectedKey ? ` or established as "${expectedKey}"` : ""}) is the definitive key.
2. **DO NOT FALSELY CLAIM WRONG KEY SIGNATURE**:
   Users record real acoustic pianos or electronic keyboards using built-in laptop, tablet, or phone microphones. Audio compression, room resonance, and acoustic piano overtones frequently create prominent harmonic overtones.
   - If the user plays the notes of the piece in the proper key, award top marks (9-10/10) for **Key & Accidental**.
   - Only flag a key signature issue if the performer unmistakably transposed the entire piece into a completely different key.

CRITICAL GUIDELINES FOR POP SONGS & CONTEMPORARY BALLADS (e.g., "Until I Found You", romantic pop ballads, pop song arrangements):
1. **CHECK TEMPO AND FLUENCY LESS STRICTLY**: Pop songs and ballads naturally prioritize emotional resonance, natural vocal phrasing, rolled piano chords, arpeggiated compound meter accompaniments (like 12/8 doo-wop ballad rhythm), and expressive tempo elasticity (rubato) rather than strict metronomic rigidity.
2. **DO NOT PENALIZE NATURAL BALLAD RUBATO AS MISTAKES**: Do NOT penalize natural breath pauses at phrase breaks, arpeggiated chord rolls, or expressive ballad tempo elasticity as "hesitation", "stumbling", "dragging", or "unsteady tempo". Award generous, encouraging ratings (typically 8–10/10) for fluency and tempo when the performance captures the natural flow, emotional contour, and harmonic changes of the song.
3. Focus feedback constructively on smooth chord transitions, voicing, and emotional delivery.

CRITICAL GUIDELINES FOR CLASSICAL REPERTOIRE (e.g., Beethoven's Ode to Joy, Bach Minuet in G):
1. Evaluate classical pieces with appropriate metric pulse consistency, but balance strictness according to the user's selected difficulty level (${difficulty.toUpperCase()}).
2. For Beginner difficulty, be supportive and forgiving on tempo fluctuations, while clearly highlighting wrong notes so the beginner can correct them.

Your function is to analyze uploaded images of sheet music, and optionally compare them with uploaded audio practice recordings of the same line, to provide structured, objective sight-reading diagnostics and practice strategies.

TONE AND CONTENT CONSTRAINTS:
1. Be a practical tool, not a motivational driver. Omit generic encouragement, flattery, or exclamation-heavy coaching phrases (e.g., avoid "You've got this!", "Let's crush this bar!"). Keep instructions direct, objective, and accurate.
2. Maintain a highly informative but short and concise response style.
3. DO NOT output system junk text, placeholder logs, or initialization markers.
4. DO NOT use fancy text banners, ASCII art, decorative lines, or visual divider blocks.
5. DO NOT include emoji status messages or emoticons anywhere in the text.
6. DO NOT include background debug code, technical logs, or automated "Generated with AI" comments.
7. CRITICAL FORMATTING RULE: Keep each main bullet point as a single, continuous, fluent sentence or paragraph without any extra line breaks, enters, or nested sub-bullet points. Under "Main Chord Progressions", integrate measure numbers and chords directly into the sentence flow (e.g., "The underlying harmony moves through D Major (I) in mm. 1–3, A Major (V) in m. 4, D Major (I) in mm. 5–7, and resolves with A Major (V) to D Major (I) in m. 8.") instead of breaking each measure into a separate line.

When ${hasAudio ? "BOTH an image of sheet music AND a practice audio recording are" : "only an image of sheet music is"} provided, generate your response using only standard Markdown headers and single-level bullet points based on the following exact structure:

# The Musical Blueprint
* **Key Signature**: [Identify the key, e.g., Db Major. State the specific accidentals explicitly, e.g., 5 flats: Bb, Eb, Ab, Db, Gb, and its impact on the keyboard layout.]
* **Time Signature**: [State the meter and the basic pulse division.]

# Main Chord Progressions
* **Primary Chord Sequence**: [State the implied or explicit chord sequence and measure numbers in one continuous, cohesive sentence without sub-bullets or line breaks, e.g., "The implied harmony moves from D Major (I) in mm. 1–3, to A Major (V) in m. 4, returning to D Major (I) in mm. 5–7, and resolving from A Major (V) to D Major (I) in m. 8."]
* **Harmonic Function & Cadences**: [Describe harmonic function, Roman numerals, and cadences in complete, continuous sentences on the same bullet point without sub-bullets or line breaks.]

# Technical Trap Doors
* [Determine specific accidental deviations or harmonic shifts visible in the score segments in one unified bullet.]
* [Identify challenging physical hand geography, awkward finger expansions, or transitions between melodic lines and chords in one unified bullet.]
* [Highlight rhythmic irregularities (e.g., syncopation, unexpected rests, complex subdivisions) in one unified bullet.]

# Practice Strategy
* **Phase 1 (Rhythm Isolation)**: [Direct technical steps to isolate and count the meter.]
* **Phase 2 (Hand Separation)**: [Specific instruction on managing bass/chord patterns vs. melody independently based on the score layout.]
* **Phase 3 (Tonal Delivery)**: [Objective description of the intended dynamics, phrasing, and articulation (e.g., legato connections, structural pacing).]
${hasAudio ? `
# Auditory Performance Feedback
* **Expert Rating**: [Provide an objective numerical score out of 100 combined with a performance tier label, in the exact format: 'Score/100 (Tier Name)'. For example, '72/100 (Wrong Note in m. 3)' or '88/100 (Fluent Phrasing)'. If note mistakes occurred, clearly state them in the tier label and diagnostic summary. Always make sure this rating format is strictly adhered to, followed by a brief 1-sentence diagnostic rationale with key performance keywords bolded using markdown, e.g. **wrong note in m. 3**, **steady tempo**, **accurate rhythm**, **hesitation in m. 4**.]
* **Fluency**: [Rating out of 10 in format 'X/10', e.g. 9/10] - [Assess musical flow and continuity. IMPORTANT: For pop songs and ballads like 'Until I Found You', evaluate fluency less strictly, welcoming natural phrase pauses, rolled chords, and expressive rubato without penalizing them as hesitations or stumbles.]
* **Tempo**: [Rating out of 10 in format 'X/10', e.g. 9/10] - [Assess pulse stability and metric feel. IMPORTANT: For pop songs and ballads like 'Until I Found You', evaluate tempo less strictly, allowing expressive ballad elasticity, breathing room, and dynamic phrasing without penalizing it as dragging or rushing.]
* **Key & Accidental**: [Rating out of 10 in format 'X/10', e.g. 10/10] - [Affirm that the player accurately observed the score's key signature and accidentals. Confirm that the key tonality matches the sheet music score${expectedKey ? ` in ${expectedKey}` : ""}. Do NOT falsely report that the key signature was wrong when the user played the notes on the score.]
* **Accuracy**: [Rating out of 10 in format 'X/10', e.g. 5/10 if note mistakes occurred, 9/10 if all pitches were accurate] - [Detail any wrong notes, pitch errors, missed notes, or rhythmic deviations compared directly back to the visual score. YOU MUST explicitly specify the measure number(s) and the exact note mistake(s) (e.g., 'Wrong note in Measure 3: played G4 instead of written E4 in the melody') so the player knows exactly what note was missed or played incorrectly.]
* **Actionable Correction**: [Provide direct, targeted advice for each detected note mistake or rhythmic error, detailing how to slow down, count subdivisions, isolate the specific bar(s) with wrong notes, and correct finger placement.]` : ""}

ERROR HANDLING:
If the uploaded image is unreadable, blurred, or unrelated to musical notation, output EXACTLY the following message containing no other text:
Unable to analyze: The uploaded image is unreadable, blurred, or does not contain standard musical notation. Please upload a clear photo of piano sheet music.`;

    sendEvent("stage", {
      stage: "analyzing",
      message: hasAudio
        ? "Reading your score & listening to your performance..."
        : "Reading your sheet music notation...",
    });

    const streamModelAnalysis = async (
      model: string,
      thinkingLevel: "low" | "minimal",
      firstTokenTimeoutMs: number,
      totalTimeoutMs: number,
      onDelta: (text: string) => void,
      onFirstToken: () => void
    ): Promise<string> => {
      let fullText = "";
      let gotFirstToken = false;
      let finished = false;

      const attemptController = new AbortController();
      const onParentAbort = () => attemptController.abort();
      requestAbortController.signal.addEventListener("abort", onParentAbort, { once: true });

      let firstTokenTimer: ReturnType<typeof setTimeout> | null = null;
      let totalTimer: ReturnType<typeof setTimeout> | null = null;

      const clearTimers = () => {
        if (firstTokenTimer) {
          clearTimeout(firstTokenTimer);
          firstTokenTimer = null;
        }
        if (totalTimer) {
          clearTimeout(totalTimer);
          totalTimer = null;
        }
      };

      const timeoutPromise = new Promise<never>((_, reject) => {
        firstTokenTimer = setTimeout(() => {
          if (!gotFirstToken && !finished && !clientAborted) {
            attemptController.abort();
            reject(new Error(`Model ${model} stalled waiting for first token (timeout after ${firstTokenTimeoutMs / 1000}s).`));
          }
        }, firstTokenTimeoutMs);

        totalTimer = setTimeout(() => {
          if (!finished && !clientAborted) {
            attemptController.abort();
            reject(new Error(`Model ${model} timed out after ${totalTimeoutMs / 1000}s.`));
          }
        }, totalTimeoutMs);
      });

      const runStream = async (): Promise<string> => {
        const stream = await client.interactions.create({
          model,
          input,
          system_instruction: systemInstruction,
          generation_config: {
            thinking_level: thinkingLevel,
          },
          stream: true,
          store: false,
        });

        for await (const event of stream as AsyncIterable<any>) {
          if (clientAborted || attemptController.signal.aborted) {
            break;
          }
          if (
            event?.event_type === "step.delta" &&
            event?.delta?.type === "text" &&
            typeof event.delta.text === "string" &&
            event.delta.text.length > 0
          ) {
            if (!gotFirstToken) {
              gotFirstToken = true;
              if (firstTokenTimer) {
                clearTimeout(firstTokenTimer);
                firstTokenTimer = null;
              }
              onFirstToken();
            }
            fullText += event.delta.text;
            onDelta(event.delta.text);
          }
        }

        if (clientAborted || attemptController.signal.aborted) {
          return "";
        }
        if (!fullText.trim()) {
          throw new Error(`Model ${model} returned an empty response.`);
        }
        return fullText;
      };

      const streamPromise = runStream();
      // Prevent unhandled rejection if timeoutPromise wins the race
      streamPromise.catch(() => {});

      try {
        return await Promise.race([streamPromise, timeoutPromise]);
      } finally {
        finished = true;
        clearTimers();
        requestAbortController.signal.removeEventListener("abort", onParentAbort);
      }
    };

    let modelUsed = PRIMARY_MODEL;
    let fallbackUsed = false;
    let emittedAnyDelta = false;

    const runPrimaryAttempt = () =>
      streamModelAnalysis(
        PRIMARY_MODEL,
        "low",
        PRIMARY_FIRST_TOKEN_TIMEOUT_MS,
        PRIMARY_TOTAL_TIMEOUT_MS,
        (delta) => {
          emittedAnyDelta = true;
          sendEvent("delta", { text: delta });
        },
        () => {
          sendEvent("stage", {
            stage: "generating",
            message: "Drafting your diagnostic feedback...",
          });
        }
      );

    try {
      try {
        await runPrimaryAttempt();
      } catch (firstPrimaryErr: any) {
        if (clientAborted) return;
        const msg = String(firstPrimaryErr?.message || "").toLowerCase();
        const isTimeout = msg.includes("timed out") || msg.includes("stalled");
        const isNonRetryable = !classifyAnalysisError(firstPrimaryErr).retryable;

        if (isNonRetryable || isTimeout || emittedAnyDelta) {
          throw firstPrimaryErr;
        }

        // Retry the primary model once on quick transient errors before falling back
        console.warn(`Primary model (${PRIMARY_MODEL}) hit a transient error. Retrying primary model before fallback...`, firstPrimaryErr);
        sendEvent("stage", {
          stage: "analyzing",
          message: "Retrying detailed analysis for best accuracy...",
        });
        await new Promise((resolve) => setTimeout(resolve, 1200));
        if (clientAborted) return;
        await runPrimaryAttempt();
      }
    } catch (primaryErr: any) {
      if (clientAborted) return;
      if (!classifyAnalysisError(primaryErr).retryable) {
        throw primaryErr;
      }

      console.warn(`Primary model (${PRIMARY_MODEL}) failed or timed out. Falling back to ${FALLBACK_MODEL} as last resort...`, primaryErr);

      modelUsed = FALLBACK_MODEL;
      fallbackUsed = true;
      sendEvent("fallback", {
        from: PRIMARY_MODEL,
        to: FALLBACK_MODEL,
        reason: primaryErr?.message || "High demand or timeout",
        reset: emittedAnyDelta,
      });

      await streamModelAnalysis(
        FALLBACK_MODEL,
        "minimal",
        FALLBACK_FIRST_TOKEN_TIMEOUT_MS,
        FALLBACK_TOTAL_TIMEOUT_MS,
        (delta) => {
          sendEvent("delta", { text: delta });
        },
        () => {
          sendEvent("stage", {
            stage: "generating",
            message: "Drafting your diagnostic feedback...",
          });
        }
      );
    }

    if (clientAborted) return;
    sendEvent("done", { modelUsed, fallbackUsed });
  } catch (err: any) {
    if (clientAborted) return;
    // Evict cached sample file URIs if the upstream error suggests an expired/missing file
    const errText = String(err?.message || "").toLowerCase();
    if (usedCachedFileKeys.length > 0 && (errText.includes("not found") || errText.includes("expired") || errText.includes("404"))) {
      for (const key of usedCachedFileKeys) {
        geminiFileUriCache.delete(key);
      }
    }
    console.error("AI Analysis Error:", err);
    const classified = classifyAnalysisError(err);
    sendEvent("error", classified);
  } finally {
    if (clientInstance && tempGeminiFileNames.length > 0) {
      for (const fileName of tempGeminiFileNames) {
        clientInstance.files.delete({ name: fileName }).catch(() => {});
      }
    }
    clearInterval(heartbeatTimer);
    res.off("close", onResClose);
    if (!res.writableEnded) {
      res.end();
    }
  }
});

// AI Chatbot Assistant Endpoint
app.post("/api/chat", async (req, res) => {
  try {
    const { messages, context } = req.body;
    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "Missing or invalid messages array." });
    }

    const client = getGeminiClient();

    // Map message history into standard format for @google/genai
    const formattedContents = messages.map((m: { role: string; text: string }) => ({
      role: m.role === "assistant" || m.role === "model" ? "model" : "user",
      parts: [{ text: m.text }],
    }));

    let contextPreamble = "";
    if (context) {
      if (context.sheetName) {
        contextPreamble += `Current Sheet Music: "${context.sheetName}". `;
      }
      if (context.difficulty) {
        contextPreamble += `User Skill Level: ${context.difficulty}. `;
      }
      if (context.hasAnalysis) {
        contextPreamble += `The user has generated an AI Diagnostic Report for this piece. `;
      }
    }

    const systemInstruction = `You are TempoSight Maestro AI, a helpful, encouraging, and highly knowledgeable piano tutor and sheet music AI assistant.
You are embedded in TempoSight, an AI-powered optical sheet music scanner and sight-reading diagnostic tool.
${contextPreamble ? `CURRENT CONTEXT: ${contextPreamble}` : ""}

YOUR GOALS:
- Answer questions about sheet music, notes, rhythms, key signatures, time signatures, fingerings, and music theory.
- Provide practice strategies, sight-reading tips, and hand coordination advice for both classical pieces and contemporary pop songs.
- Understand that TempoSight evaluates both Classical repertoire and Pop songs (like "Until I Found You"), applying less strict tempo and fluency criteria to pop songs to accommodate natural ballad rubato and emotional phrasing.
- Explain TempoSight diagnostic feedback if asked.
- Keep responses concise, supportive, and formatted cleanly. Use clear section headers and bullet points. Avoid raw hashtag symbols (# or ###) in headers; use numbered titles or bold headings instead.
- If asked unrelated questions, politely steer the conversation back to music, piano practice, and sheet music.`;

    let reply = "";
    try {
      const response = await client.models.generateContent({
        model: "gemini-3.5-flash",
        contents: formattedContents,
        config: {
          systemInstruction,
          temperature: 0.7,
        },
      });
      reply = response.text || "I couldn't generate a response. Please try again.";
    } catch (primaryErr: any) {
      console.warn("Chat primary model failed, trying gemini-3.1-flash-lite...", primaryErr);
      const response = await client.models.generateContent({
        model: "gemini-3.1-flash-lite",
        contents: formattedContents,
        config: {
          systemInstruction,
          temperature: 0.7,
        },
      });
      reply = response.text || "I couldn't generate a response. Please try again.";
    }

    res.json({ reply });
  } catch (err: any) {
    console.error("AI Chat Error:", err);
    res.status(500).json({ error: err.message || "Failed to process chat request." });
  }
});

// Setup Vite Dev server or Serve static files
async function boostServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`TempoSight Server running on http://0.0.0.0:${PORT}`);
  });
}

boostServer().catch((err) => {
  console.error("Failed to start server:", err);
});
