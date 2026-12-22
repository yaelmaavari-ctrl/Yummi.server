import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  generateContent: vi.fn(),
  clientOptions: vi.fn(),
  executeTool: vi.fn(),
}));

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  class GoogleGenAI {
    models = { generateContent: mocks.generateContent };
    constructor(options: unknown) {
      mocks.clientOptions(options);
    }
  }
  return { ...actual, GoogleGenAI };
});

vi.mock('../src/services/agent/agentTools', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/agent/agentTools')>();
  return { ...actual, executeTool: mocks.executeTool };
});

import { ApiError as GeminiApiError } from '@google/genai';
import {
  agentService,
  mapProviderError,
  redactSecrets,
  resetAgentClientForTests,
  toFunctionDeclarations,
} from '../src/services/agent.service';
import { getToolDefinitions } from '../src/services/agent/agentTools';
import { ApiError } from '../src/utils/ApiError';
import { UserRole } from '../src/types';

const TEST_KEY = 'AIzaSyTEST_fake_key_0123456789abcdef';
const customer = { userId: '64b000000000000000000001', activeRole: UserRole.CUSTOMER };

// ----- Gemini response builders ---------------------------------------------

function textResponse(text: string, finishReason = 'STOP') {
  return { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason }] };
}

function callResponse(...calls: { name: string; args?: Record<string, unknown>; id?: string }[]) {
  return {
    candidates: [
      {
        content: {
          role: 'model',
          parts: calls.map((call, i) => ({
            functionCall: { name: call.name, args: call.args ?? {}, id: call.id ?? `call-${i}` },
            thoughtSignature: `sig-${i}`,
          })),
        },
        finishReason: 'STOP',
      },
    ],
  };
}

type GenerateRequest = {
  model: string;
  contents: { role: string; parts: Record<string, unknown>[] }[];
  config: {
    systemInstruction: string;
    automaticFunctionCalling: unknown;
    toolConfig: { functionCallingConfig: { mode: string } };
    tools: { functionDeclarations: { name: string }[] }[];
  };
};

/** The functionResponse part sent back to Gemini in the given request. */
function sentToolResult(n: number): unknown {
  const part = request(n).contents[2].parts[0] as { functionResponse: { response: unknown } };
  return part.functionResponse.response;
}

function request(n: number): GenerateRequest {
  return mocks.generateContent.mock.calls[n][0] as GenerateRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetAgentClientForTests();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ----- Tool declarations ----------------------------------------------------

describe('toFunctionDeclarations', () => {
  it('converts every tool to a Gemini declaration with a JSON schema', () => {
    const decls = toFunctionDeclarations(getToolDefinitions(UserRole.ADMIN));
    expect(decls.length).toBeGreaterThan(0);
    for (const decl of decls) {
      expect(decl.name).toMatch(/^[a-zA-Z]+$/);
      expect(decl.description).toBeTruthy();
      expect(decl.parametersJsonSchema).toMatchObject({ type: 'object' });
    }
  });

  it('keeps role-based tool visibility', () => {
    const names = (role: UserRole) =>
      toFunctionDeclarations(getToolDefinitions(role)).map((d) => d.name);

    expect(names(UserRole.CUSTOMER)).toContain('addToCart');
    expect(names(UserRole.CUSTOMER)).not.toContain('getSalesSummary');
    expect(names(UserRole.CUSTOMER)).not.toContain('updateOrderStatus');
    expect(names(UserRole.KITCHEN)).toContain('getKitchenOrders');
    expect(names(UserRole.KITCHEN)).not.toContain('addToCart');
    expect(names(UserRole.ADMIN)).toContain('getSalesSummary');
  });
});

// ----- Chat loop ------------------------------------------------------------

describe('agentService.chat', () => {
  it('returns a plain text reply and configures Gemini safely', async () => {
    mocks.generateContent.mockResolvedValueOnce(textResponse('שלום! איך אפשר לעזור?'));

    const result = await agentService.chat('hi', [], customer);

    expect(result).toEqual({ reply: 'שלום! איך אפשר לעזור?', toolCalls: [] });
    expect(mocks.clientOptions).toHaveBeenCalledWith(expect.objectContaining({ apiKey: TEST_KEY }));
    const req = request(0);
    expect(req.model).toBe('gemini-3.5-flash-lite');
    expect(req.config.systemInstruction).toContain('עוזר Yummi');
    expect(req.config.automaticFunctionCalling).toEqual({ disable: true });
    expect(req.config.toolConfig.functionCallingConfig.mode).toBe('AUTO');
    const declared = req.config.tools[0].functionDeclarations.map((d) => d.name);
    expect(declared).toContain('addToCart');
    expect(declared).not.toContain('getSalesSummary');
  });

  it('maps history roles and keeps only the last 6 turns', async () => {
    mocks.generateContent.mockResolvedValueOnce(textResponse('ok'));
    const history = Array.from({ length: 8 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `turn ${i}`,
    }));

    await agentService.chat('latest', history, customer);

    const { contents } = request(0);
    expect(contents).toHaveLength(7);
    expect(contents[0]).toEqual({ role: 'user', parts: [{ text: 'turn 2' }] });
    expect(contents[1]).toEqual({ role: 'model', parts: [{ text: 'turn 3' }] });
    expect(contents[6]).toEqual({ role: 'user', parts: [{ text: 'latest' }] });
  });

  it('executes tools server-side with the trusted context and feeds results back', async () => {
    mocks.generateContent
      .mockResolvedValueOnce(callResponse({ name: 'getMenu', args: { categoryName: 'pizza' } }))
      .mockResolvedValueOnce(textResponse('יש לנו פיצה מרגריטה.'));
    mocks.executeTool.mockResolvedValueOnce({ products: [{ name: 'Margherita', price: 40 }] });

    const result = await agentService.chat('what pizzas?', [], customer);

    expect(mocks.executeTool).toHaveBeenCalledWith('getMenu', { categoryName: 'pizza' }, customer);
    expect(result).toEqual({
      reply: 'יש לנו פיצה מרגריטה.',
      toolCalls: [{ name: 'getMenu', arguments: { categoryName: 'pizza' } }],
    });

    const { contents } = request(1);
    // Model turn echoed back unchanged, thought signature included.
    expect(contents[1].role).toBe('model');
    expect(contents[1].parts[0]).toMatchObject({ thoughtSignature: 'sig-0' });
    // Tool result sent as a functionResponse with the matching id.
    expect(contents[2]).toEqual({
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'call-0',
            name: 'getMenu',
            response: { ok: true, data: { products: [{ name: 'Margherita', price: 40 }] } },
          },
        },
      ],
    });
  });

  it('passes tool errors back to the model instead of failing the request', async () => {
    mocks.generateContent
      .mockResolvedValueOnce(callResponse({ name: 'addToCart', args: { productName: 'xyz' } }))
      .mockResolvedValueOnce(textResponse('לא מצאתי את המוצר.'));
    mocks.executeTool.mockRejectedValueOnce(ApiError.badRequest('No product matches "xyz"'));

    const result = await agentService.chat('add xyz', [], customer);

    expect(result.reply).toBe('לא מצאתי את המוצר.');
    expect(sentToolResult(1)).toEqual({ ok: false, error: 'No product matches "xyz"' });
  });

  it('hides internal error details from the model for unexpected tool failures', async () => {
    mocks.generateContent
      .mockResolvedValueOnce(callResponse({ name: 'getMenu' }))
      .mockResolvedValueOnce(textResponse('תקלה זמנית.'));
    mocks.executeTool.mockRejectedValueOnce(new Error('Mongo connection string leaked'));

    await agentService.chat('menu', [], customer);

    expect(sentToolResult(1)).toEqual({ ok: false, error: 'Tool execution failed.' });
  });

  it('replies instantly after a successful write tool', async () => {
    mocks.generateContent.mockResolvedValueOnce(
      callResponse({ name: 'addToCart', args: { productName: 'Margherita', quantity: 2 } })
    );
    mocks.executeTool.mockResolvedValueOnce({ added: 'Margherita', quantity: 2 });

    const result = await agentService.chat('add 2 margherita', [], customer);

    expect(result.reply).toBe('הוספתי 2× Margherita לעגלה שלך!');
    expect(mocks.generateContent).toHaveBeenCalledTimes(1);
  });

  it('confirms add-ons in the instant Hebrew reply', async () => {
    mocks.generateContent.mockResolvedValueOnce(
      callResponse({ name: 'addToCart', args: { productName: 'Cheese Toast' } })
    );
    mocks.executeTool.mockResolvedValueOnce({
      added: 'Cheese Toast',
      quantity: 1,
      extras: ['black olives'],
    });

    const result = await agentService.chat('טוסט עם זיתים שחורים', [], customer);

    expect(result.reply).toBe('הוספתי 1× Cheese Toast (black olives) לעגלה שלך!');
  });

  it('confirms every product when several are added in one batch', async () => {
    mocks.generateContent.mockResolvedValueOnce(
      callResponse(
        { name: 'addToCart', args: { productName: 'Coca Cola' } },
        { name: 'addToCart', args: { productName: 'Fresh Orange Juice', quantity: '2' } }
      )
    );
    mocks.executeTool
      .mockResolvedValueOnce({ added: 'Coca Cola', quantity: 1, extras: [] })
      .mockResolvedValueOnce({ added: 'Fresh Orange Juice', quantity: 2, extras: [] });

    const result = await agentService.chat('קולה ושני מיצי תפוזים', [], customer);

    expect(result.reply).toBe('הוספתי לעגלה שלך: 1× Coca Cola, 2× Fresh Orange Juice.');
    expect(mocks.generateContent).toHaveBeenCalledTimes(1);
  });

  it('lets the model ask the user when one add in the batch is ambiguous', async () => {
    mocks.generateContent
      .mockResolvedValueOnce(
        callResponse(
          { name: 'addToCart', args: { productName: 'Coca Cola' } },
          { name: 'addToCart', args: { productName: 'pizza' } }
        )
      )
      .mockResolvedValueOnce(textResponse('הוספתי קולה. איזו פיצה תרצה: מרגריטה או פפרוני?'));
    mocks.executeTool
      .mockResolvedValueOnce({ added: 'Coca Cola', quantity: 1, extras: [] })
      .mockRejectedValueOnce(
        ApiError.badRequest('"pizza" matches several products. Ask the user which one they want.')
      );

    const result = await agentService.chat('קולה ופיצה', [], customer);

    // No instant reply: the failure must reach the model so it can ask.
    expect(mocks.generateContent).toHaveBeenCalledTimes(2);
    expect(result.reply).toContain('איזו פיצה');
  });

  it('logs unexpected tool failures server-side without exposing them to the model', async () => {
    mocks.generateContent
      .mockResolvedValueOnce(callResponse({ name: 'addToCart', args: { productName: 'x' } }))
      .mockResolvedValueOnce(textResponse('לא הצלחתי להוסיף.'));
    mocks.executeTool.mockRejectedValueOnce(
      new TypeError("Cannot read properties of undefined (reading 'toLowerCase')")
    );

    await agentService.chat('add x', [], customer);

    expect(sentToolResult(1)).toEqual({ ok: false, error: 'Tool execution failed.' });
    expect(console.error).toHaveBeenCalledWith(
      '[agent] tool execution error',
      expect.objectContaining({ tool: 'addToCart', errorName: 'TypeError' })
    );
  });

  it('tells the model to ask on ambiguity and never claim failed additions', async () => {
    mocks.generateContent.mockResolvedValueOnce(textResponse('שלום'));
    await agentService.chat('hi', [], customer);

    const prompt = request(0).config.systemInstruction;
    expect(prompt).toContain('אל תבחר בעצמך');
    expect(prompt).toContain('לעולם אל תאמר שהוספת משהו לעגלה אם addToCart לא הצליח');
  });

  it('forces a text answer with function calling off when rounds are exhausted', async () => {
    mocks.generateContent
      .mockResolvedValueOnce(callResponse({ name: 'getMenu' }))
      .mockResolvedValueOnce(callResponse({ name: 'getMenu' }))
      .mockResolvedValueOnce(callResponse({ name: 'getMenu' }))
      .mockResolvedValueOnce(textResponse('הנה התפריט.'));
    mocks.executeTool.mockResolvedValue({ products: [] });

    const result = await agentService.chat('menu', [], customer);

    expect(result.reply).toBe('הנה התפריט.');
    expect(mocks.generateContent).toHaveBeenCalledTimes(4);
    expect(request(3).config.toolConfig.functionCallingConfig.mode).toBe('NONE');
  });

  it('retries once on a malformed function call', async () => {
    mocks.generateContent
      .mockResolvedValueOnce(textResponse('', 'MALFORMED_FUNCTION_CALL'))
      .mockResolvedValueOnce(textResponse('תשובה תקינה'));

    const result = await agentService.chat('hi', [], customer);

    expect(result.reply).toBe('תשובה תקינה');
    expect(mocks.generateContent).toHaveBeenCalledTimes(2);
  });

  it('returns a polite reply when Gemini blocks the prompt or answer', async () => {
    mocks.generateContent.mockResolvedValueOnce({ promptFeedback: { blockReason: 'SAFETY' } });
    expect((await agentService.chat('x', [], customer)).reply).toContain('לא אוכל לעזור');

    mocks.generateContent.mockResolvedValueOnce(textResponse('', 'SAFETY'));
    expect((await agentService.chat('x', [], customer)).reply).toContain('לא אוכל לעזור');
  });

  it('fails with 502 on an empty response', async () => {
    mocks.generateContent.mockResolvedValueOnce({ candidates: [] });
    await expect(agentService.chat('hi', [], customer)).rejects.toMatchObject({
      statusCode: 502,
    });
  });

  it('maps provider errors and logs them without the API key', async () => {
    mocks.generateContent.mockRejectedValueOnce(
      new GeminiApiError({
        status: 404,
        message: `models/gemini-x is not found. request: ?key=${TEST_KEY}`,
      })
    );

    const err = await agentService.chat('hi', [], customer).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ statusCode: 502, details: undefined });
    const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logged).toContain('"status":404');
    expect(logged).toContain('gemini-3.5-flash-lite');
    expect(logged).not.toContain(TEST_KEY);
  });
});

// ----- Error mapping --------------------------------------------------------

describe('mapProviderError', () => {
  const gemini = (status: number, message: string) => new GeminiApiError({ status, message });

  it('maps rate limits to 429', () => {
    expect(mapProviderError(gemini(429, 'RESOURCE_EXHAUSTED')).statusCode).toBe(429);
  });

  it('maps bad requests to a "rephrase" 502', () => {
    expect(mapProviderError(gemini(400, 'Invalid schema')).message).toContain('נסח מחדש');
  });

  it('treats an invalid API key as "unavailable", not a user error', () => {
    const mapped = mapProviderError(gemini(400, 'API key not valid. Please pass a valid API key.'));
    expect(mapped.statusCode).toBe(502);
    expect(mapped.message).toContain('אינו זמין');
  });

  it('maps auth, server, timeout and network failures to 502', () => {
    for (const err of [
      gemini(403, 'PERMISSION_DENIED'),
      gemini(500, 'INTERNAL'),
      gemini(503, 'UNAVAILABLE'),
      new Error('The operation was aborted due to timeout'),
      new TypeError('fetch failed'),
    ]) {
      expect(mapProviderError(err).statusCode).toBe(502);
    }
  });

  it('passes our own ApiErrors through unchanged', () => {
    const own = new ApiError(503, 'not configured');
    expect(mapProviderError(own)).toBe(own);
  });
});

describe('redactSecrets', () => {
  it('removes the configured key, Google/OpenAI-style keys, bearer tokens and key params', () => {
    const out = redactSecrets(
      `${TEST_KEY} AIzaSyOTHERkey_abcdefghijklmnopqrstu sk-proj-abc123def456 ` +
        'Bearer abc.def.ghi https://x.googleapis.com/v1?key=secret123&alt=json'
    );
    expect(out).not.toMatch(/AIza|sk-proj|abc\.def|secret123/);
    expect(out).toContain('alt=json');
  });
});

// ----- Configuration --------------------------------------------------------

describe('when GEMINI_API_KEY is not set', () => {
  it('returns 503 without calling the provider', async () => {
    vi.resetModules();
    vi.stubEnv('GEMINI_API_KEY', '');
    try {
      const fresh = await import('../src/services/agent.service');
      await expect(fresh.agentService.chat('hi', [], customer)).rejects.toMatchObject({
        statusCode: 503,
      });
      expect(mocks.generateContent).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});
