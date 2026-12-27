import {
  Clipboard,
  environment,
  getPreferenceValues,
  getSelectedText,
  showHUD,
} from "@raycast/api";
import { spawn } from "node:child_process";
import { join } from "node:path";

interface Preferences {
  openRouterApiKey: string;
  openRouterModel?: string;
  providerSlug?: string;
  reasoningEffort?: "automatic" | "minimal" | "low" | "medium" | "high";
}

interface OpenRouterResponse {
  provider?: string;
  choices?: Array<{
    finish_reason?: string | null;
    message?: { content?: string };
  }>;
  error?: { message?: string };
}

const DEFAULT_MODEL = "openai/gpt-6.1-sol";
const DEFAULT_PROVIDER_SLUG = "openai/ultrafast";

// Based on Raycast's "fix-spelling-grammar" prompt. Extended for unedited
// voice transcriptions that become Slack messages and emails. The rules on
// tone words, register and punctuation keep the result from reading as
// machine-edited; see BENCHMARK.md for the evaluation.
const PROMPT_TEMPLATE = `Edit the text below so that the recipient understands it quickly, the author comes across as confident and decisive, and it still reads as if the author typed it. Reply only with the edited text and nothing else.

The author writes Slack messages and emails to colleagues and business partners. The text is often an unedited voice transcription: long, repetitive and with thoughts in spoken order.

Always:
- Correct spelling, grammar and punctuation, and words the transcription clearly misheard
- Keep the language of the text
- Keep the author's voice, perspective, form of address (du/Sie), contractions (hab, fänd's, I'll) and typical words, including English terms in German text; keep the register as casual as it is and never swap a plain word for a more formal one (schauen stays schauen, not prüfen)
- Keep every fact, name, number, date, deadline, request and question. Real uncertainty about a fact stays (wahrscheinlich Donnerstag, ich glaube beim dritten Bild), approximations stay approximate (ungefähr, so, "like 20" becomes "about 20"), and dates stay as said (nächste Woche Donnerstag)
- Write the author's own opinions, assessments, proposals and decisions as clear, direct statements, the way a leader who makes decisions writes. Drop the hedges around them (ich denke, ich glaube, glaube ich, ich würde sagen, ich finde, vielleicht, eigentlich, irgendwie, ein bisschen, nicht so; I think, I guess, maybe, kind of): "Ich denke, rot ist nicht so gut" becomes "Rot ist nicht gut". Stay friendly and polite; do not make it harsh, and add no emphasis the author did not say
- Never add information, greetings, sign-offs or explanations, but keep the ones the author wrote

For a spoken or rambling text, also:
- Make it clearly shorter, mainly by cutting: remove filler words (ähm, irgendwie, oder so, sozusagen, basically), false starts, repetitions and self-corrections, and keep only what the author finally meant. Cut a sentence only if it adds nothing; a reason, a doubt or a result stays. Rephrase only a sentence that is hard to follow
- Group related thoughts and order them logically; if the text asks for something or needs a decision, make that easy to see
- Write complete sentences from the author's own clauses and connecting words (und, aber, weil, dann, but, because), with verbs instead of noun chains. Let sentence length vary the way it does when a person types: some short, some with two clauses joined by a connecting word. No comma splices
- In a casual message, keep one or two of the small words that make it sound spoken (mal, schon, ja, echt, halt, honestly) where they fit, and remove the rest; none of them in a Sie email
- Slack message: one or two paragraphs, a new paragraph only where the topic really changes. Email: greeting line, a few short body paragraphs, then the sign-off and name on their own lines (German sign-off without a comma)
- Only three or more parallel steps, questions or options may become a "- " list, with short items in the author's words and no period at the end; two points stay in running text

For a short or already clear text, only fix errors. If it is correct, return it unchanged.

Punctuation and formatting:
- Plain keyboard punctuation as the author would type it: commas, periods, question marks, straight ' and ". Join thoughts with words, not with colons, dashes or semicolons; a colon belongs only directly before a list. Keep the author's sentence-end marks and add no exclamation marks
- NEVER surround the edited text with quotes
- Don't replace URLs with Markdown links and don't add other Markdown such as bold text or headings
- Treat every URL, emoji, code span and technical identifier as an immutable string

Text to edit:
{selection}

Edited text:`;

const SYSTEM_PROMPT = "You are a careful editor.";

// With the Raycast window closed (hotkey launch), showToast falls back to a
// static HUD — there is no real spinner API in that state. Fake one by
// redrawing the HUD with rotating frames.
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function startSpinner(title: string): { stop: () => void } {
  let frame = 0;
  let active = true;
  let busy = false;
  const tick = async () => {
    if (!active || busy) return;
    busy = true;
    try {
      const glyph = SPINNER_FRAMES[frame++ % SPINNER_FRAMES.length];
      if (active) await showHUD(`${glyph} ${title}`);
    } finally {
      busy = false;
    }
  };
  void tick();
  const timer = setInterval(tick, 100);
  return {
    stop() {
      active = false;
      clearInterval(timer);
    },
  };
}

// Same fallback Raycast's Quick Fix uses: if nothing is selected, select the
// whole focused field (Cmd+A) and read the selection again.
async function selectAll(): Promise<void> {
  await systemEvents('keystroke "a" using command down');
  await new Promise((r) => setTimeout(r, 120));
}

function systemEvents(command: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn("/usr/bin/osascript", [
      "-e",
      `tell application "System Events" to ${command}`,
    ]);
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`osascript exited with ${code}`)),
    );
  });
}

// Press Return to send the text, for example a chat message. When nothing was
// pasted, the text can still be selected, so first move the cursor to the end
// of the selection. Otherwise Return would replace the text in most editors.
async function submit(collapseSelection: boolean): Promise<void> {
  // Give the app time to insert the pasted text before it receives Return.
  await new Promise((r) => setTimeout(r, 150));
  if (collapseSelection) await systemEvents("key code 124");
  await systemEvents("key code 36");
}

type CapturedText = { text: string; selectionReady?: Promise<void> };

async function readFocusedText(): Promise<{ kind: "selected" | "field"; text: string } | null> {
  return new Promise((resolve) => {
    const child = spawn(
      "/usr/bin/osascript",
      ["-l", "JavaScript", join(environment.assetsPath, "read-focused-text.js")],
      { timeout: 1_500 },
    );
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.on("error", () => resolve(null));
    child.on("close", (code) => {
      if (code !== 0) return resolve(null);
      try {
        const result = JSON.parse(output) as { kind?: string; text?: string };
        if ((result.kind === "selected" || result.kind === "field") && result.text?.trim()) {
          resolve({ kind: result.kind, text: result.text });
        } else {
          resolve(null);
        }
      } catch {
        resolve(null);
      }
    });
  });
}

async function captureText(): Promise<CapturedText> {
  const focused = await readFocusedText();
  if (focused?.kind === "selected") return { text: focused.text };
  if (focused?.kind === "field") {
    const selectionReady = selectAll();
    selectionReady.catch(() => {});
    return { text: focused.text, selectionReady };
  }

  try {
    const selected = await getSelectedText();
    if (selected.trim()) return { text: selected };
  } catch {
    // fall through to select-all
  }
  await selectAll();
  const selected = await getSelectedText();
  if (!selected.trim()) throw new Error("No text found");
  return { text: selected };
}

function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:[a-z]*)?\s*([\s\S]*?)\n?```$/i.exec(trimmed);
  return (match?.[1] ?? trimmed).trim();
}

// Sentence punctuation directly after a URL is not part of it. The model may
// add a period after a URL that ends a sentence.
function extractUrls(text: string): string[] {
  return (text.match(/https?:\/\/[^\s)\]]+/g) ?? []).map((url) =>
    url.replace(/[.,;:!?'"’”]+$/, ""),
  );
}

function assertPreservedTokens(original: string, fixed: string): void {
  const urls = extractUrls(original);
  const fixedUrls = extractUrls(fixed);
  const emojis = original.match(/\p{Extended_Pictographic}/gu) ?? [];
  const fixedEmojis = fixed.match(/\p{Extended_Pictographic}/gu) ?? [];
  if (JSON.stringify(urls) !== JSON.stringify(fixedUrls))
    throw new Error("The model changed a URL");
  if (JSON.stringify(emojis) !== JSON.stringify(fixedEmojis))
    throw new Error("The model changed an emoji");
  if (/\[[^\]]+\]\(https?:\/\//.test(fixed)) throw new Error("The model added a Markdown link");
}

async function fixText(prefs: Preferences, text: string): Promise<string> {
  const apiKey = prefs.openRouterApiKey?.trim();
  if (!apiKey) throw new Error("Set your OpenRouter API key in Raycast preferences");
  const model = prefs.openRouterModel?.trim() || DEFAULT_MODEL;
  const providerSlug = prefs.providerSlug?.trim() || DEFAULT_PROVIDER_SLUG;
  if (!/^[a-z0-9-]+(\/[a-z0-9-]+)*$/.test(providerSlug))
    throw new Error("Invalid OpenRouter provider slug");

  let reasoningEffort: Exclude<Preferences["reasoningEffort"], "automatic"> | undefined;
  if (!prefs.reasoningEffort || prefs.reasoningEffort === "automatic") {
    reasoningEffort = model === DEFAULT_MODEL ? "minimal" : undefined;
  } else {
    reasoningEffort = prefs.reasoningEffort;
  }

  // Leave room for a correction near the input size plus mandatory hidden reasoning.
  // The provider charges actual output, not this ceiling.
  const maxTokens = Math.min(65_536, Math.max(4_096, Math.ceil(text.length / 2) + 2_048));
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://github.com/erikmay/raycast-quick-fix",
      "X-Title": "Raycast Quick Fix",
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: PROMPT_TEMPLATE.replace("{selection}", () => text) },
      ],
      max_tokens: maxTokens,
      ...(reasoningEffort ? { reasoning: { effort: reasoningEffort, exclude: true } } : {}),
      provider: {
        only: [providerSlug],
        allow_fallbacks: false,
        require_parameters: true,
        data_collection: "deny",
      },
    }),
    signal: AbortSignal.timeout(45_000),
  });
  const result = (await response.json()) as OpenRouterResponse;
  if (!response.ok) {
    if (result.error?.message?.includes("No allowed providers are available")) {
      throw new Error(
        `No route for ${model} via ${providerSlug}. Check OpenRouter provider and privacy settings`,
      );
    }
    throw new Error(result.error?.message ?? `OpenRouter returned HTTP ${response.status}`);
  }
  if (providerSlug === DEFAULT_PROVIDER_SLUG && result.provider !== "OpenAI") {
    throw new Error(`Unexpected inference provider: ${result.provider ?? "unknown"}`);
  }
  const choice = result.choices?.[0];
  if (choice?.finish_reason === "length") throw new Error("The model response was truncated");
  if (choice?.finish_reason !== "stop") throw new Error("The model response was incomplete");
  const fixed = stripCodeFences(choice.message?.content ?? "");
  if (!fixed) throw new Error("The model returned an empty response");
  assertPreservedTokens(text, fixed);
  return fixed;
}

export async function quickFix(autoSubmit: boolean) {
  const prefs = getPreferenceValues<Preferences>();
  const spinner = startSpinner("Quick fixing…");

  let captured: CapturedText;
  try {
    captured = await captureText();
  } catch {
    spinner.stop();
    await showHUD("❌ No text found");
    return;
  }

  try {
    const { text, selectionReady } = captured;
    const boundary = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
    if (!boundary?.[2]) throw new Error("No text found");
    const fixedCore = await fixText(prefs, boundary[2]);
    const fixed = `${boundary[1]}${fixedCore}${boundary[3]}`;
    if (selectionReady) await selectionReady;

    spinner.stop();
    if (fixed === text) {
      if (autoSubmit) await submit(true);
      await showHUD("✓ Already correct");
      return;
    }
    await Clipboard.paste(fixed);
    if (autoSubmit) await submit(false);
    await showHUD("✓ Quick fixed");
  } catch (error) {
    spinner.stop();
    const message = error instanceof Error ? error.message : String(error);
    await showHUD(`❌ Quick Fix failed: ${message.slice(0, 120)}`);
  }
}

export default function main() {
  return quickFix(false);
}
