// src/services/invoice-extractor.service.t
import {
  GenerateContentResponseUsageMetadata,
  GoogleGenAI,
  MediaResolution,
  ThinkingLevel,
} from '@google/genai';
import {
  DISALLOWED_REMARKS,
  DEFAULT_MODEL,
  DEFAULT_MAX_RETRIES,
  DEFAULT_BACKOFF,
  INVOICE_GENERATION_PROMPT,
} from '../types/Constant/index.js';
import { InvoiceData, ProductItem, OtherCharge } from '../types/Invoice.js';
import { ExtractInvoiceOptions, GenerateInvoiceResponse } from '../types/types.js';
import { ApiUtility } from '../utility/ApiUtility.js';
import { INVOICE_SCHEMA } from '../types/Constant/InvoiceQR.js';
import { Logger } from '../utility/Logger.js';

export class GeminiService {
  private static async generateWithFallback(
    ai: GoogleGenAI,
    model: string,
    modelSecondary: string | undefined,
    imagePart: { inlineData: { data: string; mimeType: string } },
    textPart: { text: string },
  ) {
    const generate = (selectedModel: string) =>
      ai.models.generateContent({
        model: selectedModel,
        contents: { parts: [imagePart, textPart] },
        config: {
          responseMimeType: 'application/json',
          mediaResolution: MediaResolution.MEDIA_RESOLUTION_HIGH,
          thinkingConfig: {
            thinkingLevel: ThinkingLevel.MEDIUM,
          },
          responseSchema: INVOICE_SCHEMA,
        },
      });

    try {
      return await generate(model);
    } catch (error) {
      // If the primary model fails with a 503, we attempt the secondary model if provided and different from the primary.
      if (!ApiUtility.isServiceUnavailableError(error)) {
        throw error;
      }

      if (!modelSecondary || modelSecondary === model) {
        throw error;
      }

      Logger.info('Primary Gemini model returned HTTP 503. Switching to secondary model.', {
        model,
        modelSecondary,
      });

      // If the secondary model fails, its error propagates directly.
      return await generate(modelSecondary);
    }
  }

  static async extractInvoiceData(
    base64Image: string,
    mimeType: string,
    options: ExtractInvoiceOptions,
  ): Promise<{
    invoiceDate: InvoiceData;
    usageMetadata: GenerateContentResponseUsageMetadata | undefined;
  }> {
    const {
      apiKey,
      model = DEFAULT_MODEL,
      modelSecondary,
      maxRetries = DEFAULT_MAX_RETRIES,
      initialBackoffMs = DEFAULT_BACKOFF,
    } = options;

    if (!apiKey) {
      Logger.error('Gemini API key is missing in options');
      throw new Error('API key is required.');
    }

    if (!base64Image || !mimeType) {
      Logger.error('Base64 image data or MIME type is missing', { base64Image, mimeType });
      throw new Error('Invalid image input.');
    }

    const ai = new GoogleGenAI({ apiKey });

    const imagePart = {
      inlineData: {
        data: base64Image,
        mimeType,
      },
    };

    Logger.info('Prepared image part for Gemini API', { mimeType, imageSize: base64Image.length });

    const textPart = {
      text: INVOICE_GENERATION_PROMPT,
    };

    Logger.info('Starting invoice data extraction with Gemini API', { model, maxRetries });

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        Logger.info(`Attempt ${attempt + 1} to extract invoice data from image`);
        const response = await this.generateWithFallback(
          ai,
          model,
          modelSecondary,
          imagePart,
          textPart,
        );

        Logger.info('Received response from Gemini API', { response });

        if (!response?.text) {
          Logger.error('Gemini API returned empty response', { attempt });
          throw new Error('Empty AI response.');
        }

        Logger.info('Raw AI Response:', { rawInvoice: response.text });

        const parsed = JSON.parse(ApiUtility.sanitizeJson(response.text)) as InvoiceData;

        Logger.info('Parsed AI Response:', parsed);

        if (!parsed.invoiceNo) {
          Logger.error('Parsed invoice data is missing invoice number', { parsed });
          throw new Error('Invoice number is required in the extracted data and was not found.');
        }
        const products = ApiUtility.attachIds<ProductItem>(
          ApiUtility.ensureArray<ProductItem>(parsed.products),
        );

        const otherCharges = ApiUtility.attachIds<OtherCharge>(
          ApiUtility.ensureArray<OtherCharge>(parsed.otherCharges),
        );

        const invoiceDate: InvoiceData = {
          ...parsed,
          products,
          otherCharges,
          remarks: ApiUtility.cleanRemarks(parsed.remarks, DISALLOWED_REMARKS),
        };
        return { invoiceDate, usageMetadata: response.usageMetadata };
      } catch (error) {
        const message =
          error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();

        Logger.error('Error during invoice data extraction attempt', {
          attempt,
          error,
        });

        // Do not retry a 503 here.
        // The fallback helper has already tried the secondary model.
        if (ApiUtility.isServiceUnavailableError(error)) {
          throw error;
        }

        if (ApiUtility.isHardQuotaError(message)) {
          throw error;
        }

        if (ApiUtility.isTransientRateLimitError(message) && attempt < maxRetries - 1) {
          const maxBackoffMs = 30_000;

          // Exponential backoff with full jitter.
          const backoff = Math.random() * Math.min(maxBackoffMs, initialBackoffMs * 2 ** attempt);

          Logger.info('Transient error detected, applying backoff before retrying.', {
            attempt: attempt + 1,
            backoffMs: Math.round(backoff),
          });

          await ApiUtility.delay(backoff);
          continue;
        }

        throw error;
      }
    }
    Logger.error('Invoice extraction failed after maximum retries', { maxRetries });
    throw new Error('Invoice extraction failed after retries.');
  }
}
