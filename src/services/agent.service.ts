import type {
  Content,
  FunctionCallingConfigMode,
  FunctionDeclaration,
  GenerateContentResponse,
  GoogleGenAI,
  Part,
} from '@google/genai' with { 'resolution-mode': 'import' };
import { env, isAiConfigured } from '../config/env';
import { UserRole } from '../types';
import { ApiError } from '../utils/ApiError';
import {
  AgentToolDefinition,
  executeTool,
  getToolDefinitions,
  ToolContext,
} from './agent/agentTools';

/** A single turn of the conversation as supplied by the client. */
export interface ChatHistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** A record of a tool the agent chose to call, for transparency in the UI. */
export interface ToolCallTrace {
  name: string;
  arguments: Record<string, unknown>;
}

export interface AgentChatResult {
  reply: string;
  toolCalls: ToolCallTrace[];
}

/** Tools that mutate data — when one succeeds we can reply instantly in Hebrew. */
const WRITE_TOOLS = new Set([
  'addToCart',
  'updateCartItem',
  'removeFromCart',
  'placeOrder',
  'cancelMyOrder',
  'updateOrderStatus',
]);

interface ToolBatchResult {
  name: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

/** "2× Margherita Pizza (mashrooms, corn)" for one successful addToCart result. */
function describeAddedItem(data: Record<string, unknown> | undefined): string {
  const extras = Array.isArray(data?.['extras']) ? (data['extras'] as unknown[]) : [];
  const extrasText = extras.length > 0 ? ` (${extras.map(String).join(', ')})` : '';
  return `${data?.['quantity'] ?? 1}× ${data?.['added'] ?? 'פריט'}${extrasText}`;
}

/**
 * Builds an instant Hebrew reply when a write tool succeeds (skips another LLM call).
 * Returns null when any call in the batch failed, so the model can explain the
 * failure or ask the user (e.g. which pizza) instead of hiding it.
 */
function buildFastReply(results: ToolBatchResult[]): string | null {
  if (results.some((r) => !r.ok)) {
    return null;
  }
  const successes = results.filter((r) => WRITE_TOOLS.has(r.name));
  if (successes.length === 0) {
    return null;
  }

  // Several products added in one batch: confirm all of them, not only the last.
  if (successes.length > 1 && successes.every((r) => r.name === 'addToCart')) {
    const items = successes.map((r) => describeAddedItem(r.data as Record<string, unknown>));
    return `הוספתי לעגלה שלך: ${items.join(', ')}.`;
  }

  const last = successes[successes.length - 1];
  const data = last.data as Record<string, unknown> | undefined;

  switch (last.name) {
    case 'addToCart':
      return `הוספתי ${describeAddedItem(data)} לעגלה שלך!`;
    case 'updateCartItem':
      return `עדכנתי את הכמות של ${data?.['updated'] ?? 'הפריט'} בעגלה.`;
    case 'removeFromCart':
      return `הסרתי את ${data?.['removed'] ?? 'הפריט'} מהעגלה.`;
    case 'placeOrder':
      return `ההזמנה בוצעה בהצלחה! מספר הזמנה: ${String(data?.['orderId'] ?? '')
        .slice(-6)
        .toUpperCase()}. סה"כ: ₪${data?.['total'] ?? ''}.`;
    case 'cancelMyOrder':
      return `ההזמנה בוטלה בהצלחה.`;
    case 'updateOrderStatus':
      return `ההזמנה #${data?.['ref'] ?? ''} עודכנה לסטטוס ${data?.['status'] ?? ''}.`;
    default:
      return 'בוצע בהצלחה!';
  }
}

/**
 * System prompt (Hebrew).
 *
 * Key rules enforced here:
 * - Always reply in Hebrew.
 * - Use tools for live data; never invent information.
 * - The assistant discovers order details itself (via the order tools) instead
 *   of asking the user to describe what is in an order.
 * - Employees (kitchen/delivery/admin) can manage orders through their tools.
 * - Confirm before placing or cancelling customer orders.
 */
const SYSTEM_PROMPT = `אתה "עוזר Yummi", עוזר ידידותי למערכת הזמנות האוכל Yummi.

שפה: ענה תמיד בעברית, לא משנה באיזו שפה המשתמש כותב.

כלים: השתמש בכלים הזמינים כדי לשלוף מידע אמיתי (תפריט, מחירים, שעות פעילות, הזמנות). לעולם אל תמציא פריטים, מחירים או פרטי הזמנה — תמיד בדוק דרך הכלים.

לקוחות יכולים: להוסיף לעגלה, לצפות/לעדכן/להסיר פריטים מהעגלה, לבצע הזמנה, ולבטל הזמנה שעדיין בסטטוס RECEIVED.

הוספה לעגלה:
- קרא קודם ל-getMenu (אם עדיין לא קראת בשיחה הזו) ומצא את המוצר שהמשתמש ביקש. שמות המוצרים והתוספות בתפריט עשויים להיות באנגלית — התאם את מילות המשתמש (למשל "פיצה מרגריטה" → "Margherita Pizza") והעבר ל-addToCart את השם המדויק מהתפריט.
- כמות: השתמש בכמות שהמשתמש ביקש (למשל "שתי" = 2). אם לא צוינה כמות — 1.
- תוספות: העבר בשדה extras את שמות התוספות המדויקים מרשימת ה-extras של המוצר. אם תוספת שביקש לא קיימת — שאל אותו אם להוסיף בלעדיה; אל תוסיף בלי לשאול.
- אם המשתמש לא ציין איזה מוצר — שאל מה להוסיף. אל תנחש.
- אם כמה מוצרים מתאימים לבקשה (למשל "פיצה" כשיש כמה סוגי פיצה) — אל תבחר בעצמך ואל תקרא ל-addToCart. פרט את האפשרויות ושאל איזו מהן.
- אם אין בתפריט מוצר שמתאים — אמור שהוא לא קיים בתפריט והצע חלופות. אל תוסיף מוצר אחר בלי אישור.
- אם addToCart החזיר שגיאה, פעל לפי ההנחיה שבשגיאה. לעולם אל תאמר שהוספת משהו לעגלה אם addToCart לא הצליח.
- לאחר הוספה מוצלחת, אשר בעברית מה נוסף ובאיזו כמות.

הפחתת כמות:
- קרא ל-viewCart כדי לראות את הכמות הנוכחית, ואז קרא ל-updateCartItem עם הכמות המוחלטת החדשה (למשל הנוכחית פחות 1).
- אם התוצאה תהיה 0, השתמש ב-removeFromCart במקום.

עובדים (מטבח / משלוחים / מנהל):
- אתה מכיר את כל ההזמנות במערכת. כשעובד מבקש לטפל בהזמנה, אל תבקש ממנו לתאר מה יש בה — מצא אותה בעצמך.
- עובד מטבח: השתמש ב-getKitchenOrders כדי לראות את התור, וב-updateOrderStatus כדי לאשר הזמנה (APPROVED), להתחיל הכנה (IN_PREPARATION), או לסמן מוכן (READY).
- שליח: השתמש ב-getDeliveryOrders וב-updateOrderStatus כדי לסמן הזמנה כהושלמה (COMPLETED).
- מנהל: יש לך גם getAllOrders ו-getSalesSummary.
- הזמנות מזוהות לפי קוד בן 6 תווים (למשל A3F4C2) שמוצג על המסך. אם עובד נותן קוד כזה — השתמש בו ישירות. אם לא ברור לאיזו הזמנה הכוונה, קרא קודם ל-getKitchenOrders/getDeliveryOrders כדי למצוא אותה.
- מחזור חיי הזמנה: RECEIVED → APPROVED → IN_PREPARATION → READY → COMPLETED.

לפני ביצוע או ביטול הזמנה של לקוח, אשר את הפרטים עם המשתמש.

השב בקצרה ובידידותיות.`;

const FALLBACK_REPLY = 'בוצע! אשמח לעזור בכל דבר נוסף.';
const BLOCKED_REPLY =
  'מצטער, לא אוכל לעזור בבקשה הזו. אפשר לשאול אותי על התפריט, העגלה או ההזמנות.';
const FINAL_REPLY_INSTRUCTION =
  'ענה עכשיו למשתמש בעברית, בטקסט בלבד, סיכום קצר של מה שקרה. אל תקרא לכלים. ' +
  'דווח רק על פעולות שהכלי שלהן החזיר ok: true; אם פעולה נכשלה (ok: false), אמור במפורש שהיא לא בוצעה.';
const MAX_LOGGED_MESSAGE_LENGTH = 500;

type GenAiSdk = typeof import('@google/genai', { with: { 'resolution-mode': 'import' } });

interface GeminiRuntime {
  sdk: GenAiSdk;
  client: GoogleGenAI;
}

let runtimePromise: Promise<GeminiRuntime> | null = null;

/**
 * Lazily loads @google/genai (an ES module) from this CommonJS module and
 * creates one shared client.
 */
async function getRuntime(): Promise<GeminiRuntime> {
  if (!isAiConfigured) {
    throw new ApiError(503, 'AI assistant is not configured. Set GEMINI_API_KEY to enable it.');
  }
  runtimePromise ??= import('@google/genai').then((sdk) => ({
    sdk,
    client: new sdk.GoogleGenAI({
      apiKey: env.ai.apiKey,
      httpOptions: {
        timeout: env.ai.timeoutMs,
        // One retry on transient provider errors (429/5xx); more would stall the chat UI.
        retryOptions: { attempts: 2 },
      },
    }),
  }));
  try {
    return await runtimePromise;
  } catch (err) {
    runtimePromise = null; // allow a later request to retry loading
    throw err;
  }
}

/** Test hook: drops the cached client so tests can swap the SDK mock. */
export function resetAgentClientForTests(): void {
  runtimePromise = null;
}

/** Converts our provider-neutral tool definitions to Gemini function declarations. */
export function toFunctionDeclarations(defs: AgentToolDefinition[]): FunctionDeclaration[] {
  return defs.map((def) => ({
    name: def.function.name,
    description: def.function.description,
    parametersJsonSchema: def.function.parameters,
  }));
}

/** Maps client history to Gemini contents (`assistant` → `model`). */
function toContents(history: ChatHistoryMessage[], message: string): Content[] {
  return [
    // Keep only the last 6 turns to limit token usage
    ...history.slice(-6).map((turn) => ({
      role: turn.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: turn.content }],
    })),
    { role: 'user', parts: [{ text: message }] },
  ];
}

type FunctionCallPart = NonNullable<Part['functionCall']>;

interface ModelTurn {
  /** The model's content exactly as returned (keeps thought signatures intact). */
  content: Content | undefined;
  text: string;
  functionCalls: FunctionCallPart[];
  blocked: boolean;
}

function readModelTurn({ sdk }: GeminiRuntime, response: GenerateContentResponse): ModelTurn {
  const blockedReasons = new Set<string>([
    sdk.FinishReason.SAFETY,
    sdk.FinishReason.BLOCKLIST,
    sdk.FinishReason.PROHIBITED_CONTENT,
    sdk.FinishReason.SPII,
    sdk.FinishReason.RECITATION,
  ]);
  const candidate = response.candidates?.[0];
  const parts = candidate?.content?.parts ?? [];

  return {
    content: candidate?.content,
    text: parts
      .filter((part) => typeof part.text === 'string' && !part.thought)
      .map((part) => part.text)
      .join('')
      .trim(),
    functionCalls: parts
      .map((part) => part.functionCall)
      .filter((call): call is FunctionCallPart => Boolean(call?.name)),
    blocked:
      Boolean(response.promptFeedback?.blockReason) ||
      blockedReasons.has(candidate?.finishReason ?? ''),
  };
}

/**
 * Calls Gemini once. Tool execution stays on our server: automatic function
 * calling is disabled and the SDK only ever receives declarations, never code.
 * Retries once when the model emits a malformed function call.
 */
async function generate(
  { sdk, client }: GeminiRuntime,
  contents: Content[],
  functionDeclarations: FunctionDeclaration[],
  mode: FunctionCallingConfigMode
): Promise<GenerateContentResponse> {
  const hasTools = functionDeclarations.length > 0;
  const request = () =>
    client.models.generateContent({
      model: env.ai.model,
      contents,
      config: {
        systemInstruction: SYSTEM_PROMPT,
        temperature: 0.2,
        ...(hasTools
          ? { tools: [{ functionDeclarations }], toolConfig: { functionCallingConfig: { mode } } }
          : {}),
        automaticFunctionCalling: { disable: true },
      },
    });

  const response = await request();
  if (response.candidates?.[0]?.finishReason === sdk.FinishReason.MALFORMED_FUNCTION_CALL) {
    return request();
  }
  return response;
}

/** Strips the configured API key and anything shaped like a key or bearer token. */
export function redactSecrets(text: string): string {
  let out = text;
  if (env.ai.apiKey) {
    out = out.split(env.ai.apiKey).join('[REDACTED]');
  }
  return out
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]')
    .replace(/\b(?:sk|gsk|xai)[-_][A-Za-z0-9_*-]{6,}/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]');
}

/** HTTP status of a Gemini SDK error (its ApiError carries a numeric `status`). */
function providerStatus(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

/**
 * Logs the provider failure server-side so the real cause (bad model, bad key,
 * quota, …) is visible. Logs only selected fields — never the error object,
 * request options or headers, which can carry the API key.
 */
function logProviderError(err: unknown): void {
  const rawMessage = err instanceof Error ? err.message : String(err);
  console.error('[agent] AI provider error', {
    status: providerStatus(err) ?? null,
    errorName: err instanceof Error ? err.constructor.name : typeof err,
    provider: 'gemini',
    model: env.ai.model,
    message: redactSecrets(rawMessage).slice(0, MAX_LOGGED_MESSAGE_LENGTH),
  });
}

/** Logs an unexpected tool failure (tool name + error type/message only, no arguments). */
function logToolError(tool: string, err: unknown): void {
  const rawMessage = err instanceof Error ? err.message : String(err);
  console.error('[agent] tool execution error', {
    tool,
    errorName: err instanceof Error ? err.constructor.name : typeof err,
    message: redactSecrets(rawMessage).slice(0, MAX_LOGGED_MESSAGE_LENGTH),
  });
}

/**
 * Maps Gemini / network errors to user-friendly messages.
 * The raw provider message is logged, never returned to the client.
 */
export function mapProviderError(err: unknown): ApiError {
  if (err instanceof ApiError) {
    return err;
  }
  logProviderError(err);

  const status = providerStatus(err);
  const low = (err instanceof Error ? err.message : String(err)).toLowerCase();

  if (status === 429 || low.includes('resource_exhausted') || low.includes('rate limit')) {
    return new ApiError(429, 'העוזר החכם עמוס כרגע. אנא המתן דקה ונסה שוב.');
  }

  // Gemini reports a bad key as 400 INVALID_ARGUMENT — that is a server config problem.
  const isKeyProblem = low.includes('api key') || low.includes('api_key');
  if (status === 400 && !isKeyProblem) {
    return new ApiError(502, 'העוזר החכם נתקל בבעיה עם הבקשה. נסח מחדש ונסה שוב.');
  }

  return new ApiError(502, 'העוזר החכם אינו זמין כרגע. אנא נסה שוב.');
}

/** Serializes tool output to a plain JSON object (ObjectIds → strings, Dates → ISO). */
function toFunctionResponse(result: ToolBatchResult): Record<string, unknown> {
  const payload = result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
  return JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
}

/**
 * Forces a user-facing text answer once tool rounds are exhausted.
 * Tools stay declared (the conversation references them) but calling is off.
 */
async function requestFinalReply(
  runtime: GeminiRuntime,
  contents: Content[],
  functionDeclarations: FunctionDeclaration[]
): Promise<string> {
  const response = await generate(
    runtime,
    [...contents, { role: 'user', parts: [{ text: FINAL_REPLY_INSTRUCTION }] }],
    functionDeclarations,
    runtime.sdk.FunctionCallingConfigMode.NONE
  );
  const turn = readModelTurn(runtime, response);
  if (turn.blocked) {
    return BLOCKED_REPLY;
  }
  return turn.text || FALLBACK_REPLY;
}

export const agentService = {
  /**
   * Runs one agent turn using Gemini function calling.
   *
   * Natural multi-round loop (up to `maxToolRounds`):
   * - Each round the model may return text (→ done) or call tools.
   * - Tools are executed here, server-side, through `executeTool`, which
   *   enforces the allow-list, role authorization and Joi validation using the
   *   trusted JWT context — never anything the model supplies.
   * - After executing a batch we append the results and continue, so the model
   *   can react to them (e.g. retry addToCart with the exact product name).
   * - If all rounds are consumed while still calling tools, we make one final
   *   call with function calling disabled to get a plain-text answer.
   */
  async chat(
    message: string,
    history: ChatHistoryMessage[],
    ctx: ToolContext
  ): Promise<AgentChatResult> {
    const toolCalls: ToolCallTrace[] = [];

    try {
      const runtime = await getRuntime();
      const functionDeclarations = toFunctionDeclarations(getToolDefinitions(ctx.activeRole));
      const contents = toContents(history, message);

      for (let round = 0; round < env.ai.maxToolRounds; round += 1) {
        const response = await generate(
          runtime,
          contents,
          functionDeclarations,
          runtime.sdk.FunctionCallingConfigMode.AUTO
        );
        const turn = readModelTurn(runtime, response);

        if (turn.blocked) {
          return { reply: BLOCKED_REPLY, toolCalls };
        }

        // Model produced a text answer — return immediately.
        if (turn.functionCalls.length === 0) {
          if (!turn.content) {
            throw new ApiError(502, 'העוזר החכם החזיר תשובה ריקה.');
          }
          return { reply: turn.text || FALLBACK_REPLY, toolCalls };
        }

        // Echo the model's turn back unchanged: Gemini requires its thought signatures.
        // (Function calls only come from parts, so `content` is always set here.)
        contents.push(turn.content as Content);

        const responseParts: Part[] = [];
        const batchResults: ToolBatchResult[] = [];

        for (const call of turn.functionCalls) {
          const name = call.name as string;
          const args = call.args && typeof call.args === 'object' ? call.args : {};
          toolCalls.push({ name, arguments: args });

          let result: ToolBatchResult;
          try {
            result = { name, ok: true, data: await executeTool(name, args, ctx) };
          } catch (err) {
            if (!(err instanceof ApiError)) {
              // Unexpected (non-business) failure: the model only sees a generic
              // message, so record the real cause server-side.
              logToolError(name, err);
            }
            const msg = err instanceof ApiError ? err.message : 'Tool execution failed.';
            result = { name, ok: false, error: msg };
          }
          batchResults.push(result);
          responseParts.push({
            functionResponse: {
              ...(call.id ? { id: call.id } : {}),
              name,
              response: toFunctionResponse(result),
            },
          });
        }

        contents.push({ role: 'user', parts: responseParts });

        // Write tool succeeded → instant Hebrew reply, skip another slow LLM round.
        const fastReply = buildFastReply(batchResults);
        if (fastReply) {
          return { reply: fastReply, toolCalls };
        }
      }

      // Rounds exhausted while still calling tools — force a text answer.
      const reply = await requestFinalReply(runtime, contents, functionDeclarations);
      return { reply, toolCalls };
    } catch (err) {
      throw mapProviderError(err);
    }
  },
};

/** Re-exported for callers that build the trusted context. */
export type { ToolContext };
export { UserRole };
