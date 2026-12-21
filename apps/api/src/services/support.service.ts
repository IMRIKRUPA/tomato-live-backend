import { Content } from '@google/genai';
import { AppError } from '@tomato-live/shared';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { AskSupportInput } from '../schemas/support.schemas';
import { AuthenticatedUser } from '../types/express';
import {
  buildFunctionResponsePart,
  GeminiClientAdapter,
  OfficialGeminiClientAdapter,
  SUPPORT_FUNCTION_DECLARATIONS,
  SUPPORT_SYSTEM_INSTRUCTION,
} from './gemini-support.client';
import {
  calculateOrderDelayTool,
  classifyDelayReasonTool,
  DelayClassificationToolResult,
  executeAuthorizedSupportTool,
  getOrderStatusTool,
  getRiderLocationTool,
  OrderDelayToolResult,
  OrderStatusToolResult,
  RiderLocationToolResult,
  SupportToolName,
} from './support-tools.service';

const MAX_TOOL_TURNS = 4;
const MAX_TOTAL_TOOL_CALLS = 6;

export interface SupportAskResponse {
  answer: string;
  order_id: string | null;
  evidence: Record<string, unknown>;
  tools_used: SupportToolName[];
  mode: 'gemini' | 'fallback';
}

let customGeminiAdapter: GeminiClientAdapter | null = null;

export function setGeminiClientAdapter(adapter: GeminiClientAdapter | null): void {
  customGeminiAdapter = adapter;
}

function resolveGeminiAdapter(): GeminiClientAdapter | null {
  if (customGeminiAdapter) {
    return customGeminiAdapter;
  }
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return null;
  }
  return new OfficialGeminiClientAdapter(apiKey);
}

function formatFallbackAnswer(params: {
  question: string;
  statusResult: OrderStatusToolResult;
  locationResult?: RiderLocationToolResult;
  delayResult?: OrderDelayToolResult;
  classificationResult?: DelayClassificationToolResult;
}): string {
  const { statusResult, locationResult, delayResult, classificationResult } = params;
  const parts: string[] = [];

  parts.push(
    `Order ${statusResult.order_id} is currently ${statusResult.status} (payment: ${statusResult.payment_status}).`,
  );

  if (locationResult) {
    if (locationResult.available && locationResult.latitude !== null && locationResult.longitude !== null) {
      const etaText =
        locationResult.eta_minutes !== null
          ? ` Straight-line ETA to ${locationResult.eta_target}: approximately ${locationResult.eta_minutes} minute(s) (${locationResult.distance_km} km).`
          : '';
      parts.push(
        `Latest rider location recorded at ${locationResult.recorded_at}: (${locationResult.latitude}, ${locationResult.longitude}).${etaText}`,
      );
    } else if (locationResult.reason === 'no_rider_assigned') {
      parts.push('No rider is assigned to this order yet, so live location and ETA are unavailable.');
    } else if (locationResult.reason === 'no_location_recorded') {
      parts.push('A rider is assigned, but no location coordinates have been recorded yet.');
    } else {
      parts.push('The latest rider location is stale, so live coordinates and ETA are currently unavailable.');
    }
  }

  if (delayResult) {
    if (delayResult.evidence_sufficient) {
      parts.push(
        `Measured elapsed time is ${delayResult.measured_elapsed_minutes} minute(s) (no promised delivery time is stored; compared against a ${delayResult.reference_threshold_minutes}-minute operational reference threshold).`,
      );
    } else {
      parts.push(
        `Measured elapsed time is ${delayResult.measured_elapsed_minutes} minute(s), but there is insufficient evidence to determine a delivery delay.`,
      );
    }
  }

  if (classificationResult) {
    parts.push(`Delay assessment (${classificationResult.category}): ${classificationResult.summary}`);
  }

  return parts.join(' ');
}

async function runGroundedFallback(
  actor: AuthenticatedUser,
  input: AskSupportInput,
  verifiedOrderId: string,
): Promise<SupportAskResponse> {
  const lowerQuestion = input.question.toLowerCase();
  const asksAboutDelay =
    lowerQuestion.includes('late') ||
    lowerQuestion.includes('delay') ||
    lowerQuestion.includes('why') ||
    lowerQuestion.includes('long') ||
    lowerQuestion.includes('slow');
  const asksAboutLocation =
    lowerQuestion.includes('where') ||
    lowerQuestion.includes('location') ||
    lowerQuestion.includes('eta') ||
    lowerQuestion.includes('arrive') ||
    lowerQuestion.includes('rider') ||
    lowerQuestion.includes('picked');

  const toolsUsed: SupportToolName[] = ['getOrderStatus'];
  const statusResult = await getOrderStatusTool(actor, verifiedOrderId);
  const evidence: Record<string, unknown> = {
    status: statusResult.status,
    payment_status: statusResult.payment_status,
    order_status_details: statusResult,
  };

  let locationResult: RiderLocationToolResult | undefined;
  let delayResult: OrderDelayToolResult | undefined;
  let classificationResult: DelayClassificationToolResult | undefined;

  if (asksAboutLocation || !asksAboutDelay) {
    toolsUsed.push('getRiderLocation');
    locationResult = await getRiderLocationTool(actor, verifiedOrderId);
    evidence.rider_location = locationResult;
  }

  if (asksAboutDelay) {
    toolsUsed.push('calculateOrderDelay', 'classifyDelayReason');
    delayResult = await calculateOrderDelayTool(actor, verifiedOrderId);
    classificationResult = await classifyDelayReasonTool(actor, verifiedOrderId);
    evidence.delay = delayResult;
    evidence.delay_classification = classificationResult;
  }

  return {
    answer: formatFallbackAnswer({
      question: input.question,
      statusResult,
      locationResult,
      delayResult,
      classificationResult,
    }),
    order_id: statusResult.order_id,
    evidence,
    tools_used: toolsUsed,
    mode: 'fallback',
  };
}

export async function askSupport(
  actor: AuthenticatedUser,
  input: AskSupportInput,
): Promise<SupportAskResponse> {
  // Always authorize and resolve the target order strictly via JWT BEFORE calling Gemini.
  const preAuthorizedStatus = await getOrderStatusTool(actor, input.order_id);
  const authorizedOrderId = preAuthorizedStatus.order_id;

  const adapter = resolveGeminiAdapter();
  if (!adapter) {
    return runGroundedFallback(actor, input, authorizedOrderId);
  }

  const toolsUsed: SupportToolName[] = [];
  const evidence: Record<string, unknown> = {};
  let totalToolCalls = 0;

  const contents: Content[] = [
    {
      role: 'user',
      parts: [
        {
          text: `Customer question: ${input.question}\nAuthorized order UUID context: ${authorizedOrderId}`,
        },
      ],
    },
  ];

  const modelName = env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash';

  try {
    for (let turn = 0; turn < MAX_TOOL_TURNS; turn++) {
      const response = await adapter.generateWithTools({
        model: modelName,
        systemInstruction: SUPPORT_SYSTEM_INSTRUCTION,
        contents,
        tools: SUPPORT_FUNCTION_DECLARATIONS,
      });

      const functionCalls = response.functionCalls ?? [];

      if (functionCalls.length === 0) {
        const answerText = response.text?.trim();
        if (!answerText) {
          return runGroundedFallback(actor, input, authorizedOrderId);
        }

        // Ensure evidence contains at least real status if model skipped calling tools
        if (toolsUsed.length === 0) {
          evidence.status = preAuthorizedStatus.status;
          evidence.payment_status = preAuthorizedStatus.payment_status;
          evidence.order_status_details = preAuthorizedStatus;
        }

        return {
          answer: answerText,
          order_id: authorizedOrderId,
          evidence,
          tools_used: toolsUsed,
          mode: 'gemini',
        };
      }

      if (response.modelContent) {
        contents.push(response.modelContent);
      } else {
        contents.push({
          role: 'model',
          parts: functionCalls.map((fc) => ({ functionCall: fc })),
        });
      }

      const responseParts = [];
      for (const call of functionCalls) {
        if (totalToolCalls >= MAX_TOTAL_TOOL_CALLS) {
          throw new AppError(429, 'RATE_LIMITED', 'Support tool call limit exceeded');
        }
        totalToolCalls += 1;

        const toolName = call.name ?? '';
        const { tool, result } = await executeAuthorizedSupportTool(
          actor,
          toolName,
          call.args,
          authorizedOrderId,
        );

        toolsUsed.push(tool);
        if (tool === 'getOrderStatus') {
          const sr = result as OrderStatusToolResult;
          evidence.status = sr.status;
          evidence.payment_status = sr.payment_status;
          evidence.order_status_details = sr;
        } else if (tool === 'getRiderLocation') {
          evidence.rider_location = result;
        } else if (tool === 'calculateOrderDelay') {
          evidence.delay = result;
        } else if (tool === 'classifyDelayReason') {
          evidence.delay_classification = result;
        }

        responseParts.push(
          buildFunctionResponsePart(tool, { result: result as Record<string, unknown> }),
        );
      }

      contents.push({
        role: 'user',
        parts: responseParts,
      });
    }

    // Reached turn limit without final text -> safely fall back to DB-grounded answer.
    return runGroundedFallback(actor, input, authorizedOrderId);
  } catch (err) {
    // Authorization errors from explicit cross-order attempts must NOT fall back silently.
    if (err instanceof AppError && (err.statusCode === 403 || err.statusCode === 404)) {
      throw err;
    }

    logger.warn(
      { errName: err instanceof Error ? err.name : 'UnknownError' },
      'Gemini support call failed; falling back to database-grounded response',
    );
    return runGroundedFallback(actor, input, authorizedOrderId);
  }
}
