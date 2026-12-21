import {
  Content,
  FunctionCall,
  FunctionDeclaration,
  GoogleGenAI,
  Part,
  Type,
} from '@google/genai';

export interface GeminiToolCallingResponse {
  text?: string;
  functionCalls?: FunctionCall[];
  modelContent?: Content;
}

/**
 * Thin adapter over @google/genai so tests can mock Gemini network responses
 * while exercising the exact multi-turn function/tool calling loop.
 */
export interface GeminiClientAdapter {
  generateWithTools(params: {
    model: string;
    systemInstruction: string;
    contents: Content[];
    tools: FunctionDeclaration[];
  }): Promise<GeminiToolCallingResponse>;
}

export const SUPPORT_FUNCTION_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'getOrderStatus',
    description:
      'Retrieve the authenticated user\'s actual order status, payment status, item count, total, assigned rider ID, and timestamps from PostgreSQL.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        orderId: {
          type: Type.STRING,
          description: 'Optional UUID of the order. Omit to inspect the user\'s most recent accessible order.',
        },
      },
    },
  },
  {
    name: 'getRiderLocation',
    description:
      'Retrieve the assigned rider\'s latest real coordinates, timestamp, staleness flag, straight-line Haversine distance, and ETA. Returns available=false when missing or stale.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        orderId: {
          type: Type.STRING,
          description: 'Optional UUID of the order. Omit to inspect the user\'s most recent accessible order.',
        },
      },
    },
  },
  {
    name: 'calculateOrderDelay',
    description:
      'Measure actual elapsed order duration from PostgreSQL timestamps and compare it against a documented operational reference threshold (never a promised delivery time).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        orderId: {
          type: Type.STRING,
          description: 'Optional UUID of the order. Omit to inspect the user\'s most recent accessible order.',
        },
      },
    },
  },
  {
    name: 'classifyDelayReason',
    description:
      'Classify why an order may be delayed using real payment, dispatch, preparation, travel, and location evidence. Returns INSUFFICIENT_EVIDENCE when data is lacking.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        orderId: {
          type: Type.STRING,
          description: 'Optional UUID of the order. Omit to inspect the user\'s most recent accessible order.',
        },
      },
    },
  },
];

export const SUPPORT_SYSTEM_INSTRUCTION = [
  'You are Tomato Live\'s backend order support assistant.',
  'Always call the provided backend tools to retrieve factual order, rider location, delay, and delay-reason evidence before answering.',
  'Never invent or guess order statuses, rider coordinates, ETAs, promised delivery times, or delay reasons.',
  'When ETA is returned, clearly state that it is a straight-line estimate.',
  'When data is unavailable, stale, or insufficient, state that clearly.',
  'Never disclose internal errors, credentials, secrets, or information about other users\' orders.',
  'Keep answers concise, clear, and helpful.',
].join(' ');

export class OfficialGeminiClientAdapter implements GeminiClientAdapter {
  private readonly client: GoogleGenAI;

  constructor(apiKey: string) {
    this.client = new GoogleGenAI({ apiKey });
  }

  async generateWithTools(params: {
    model: string;
    systemInstruction: string;
    contents: Content[];
    tools: FunctionDeclaration[];
  }): Promise<GeminiToolCallingResponse> {
    const response = await this.client.models.generateContent({
      model: params.model,
      contents: params.contents,
      config: {
        systemInstruction: params.systemInstruction,
        tools: [{ functionDeclarations: params.tools }],
        temperature: 0.1,
      },
    });

    const candidateContent = response.candidates?.[0]?.content;
    const functionCalls = response.functionCalls;
    const text = response.text;

    return {
      text: typeof text === 'string' ? text : undefined,
      functionCalls: Array.isArray(functionCalls) ? functionCalls : undefined,
      modelContent: candidateContent,
    };
  }
}

export function buildFunctionResponsePart(
  name: string,
  responsePayload: Record<string, unknown>,
): Part {
  return {
    functionResponse: {
      name,
      response: responsePayload,
    },
  };
}
