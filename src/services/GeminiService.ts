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
import { ExtractInvoiceOptions } from '../types/types.js';
import { ApiUtility } from '../utility/ApiUtility.js';
import { INVOICE_SCHEMA } from '../types/Constant/InvoiceQR.js';
import { Logger } from '../utility/Logger.js';

export class GeminiService {
  private static async generateForModel(
    ai: GoogleGenAI,
    selectedModel: string,
    imagePart: { inlineData: { data: string; mimeType: string } },
    textPart: { text: string },
  ) {
    Logger.info('Sending invoice image to Gemini model.', {
      model: selectedModel,
      mimeType: imagePart.inlineData.mimeType,
    });

    const response = await ai.models.generateContent({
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

    Logger.info('Gemini model request completed.', {
      model: selectedModel,
      hasResponse: !!response?.text,
      responseLength: response?.text?.length || 0,
    });

    return response;
  }

  /**
   * Attempts the primary model first.
   * If the primary model returns HTTP 503, attempts the secondary model once.
   */
  private static async generateWithFallback(
    ai: GoogleGenAI,
    model: string,
    modelSecondary: string | undefined,
    imagePart: { inlineData: { data: string; mimeType: string } },
    textPart: { text: string },
  ) {
    Logger.info('Starting Gemini model execution.', {
      primaryModel: model,
      secondaryModel: modelSecondary || 'Not configured',
    });

    try {
      const response = await this.generateForModel(ai, model, imagePart, textPart);

      return {
        response,
        modelUsed: model,
      };
    } catch (error) {
      if (!ApiUtility.isServiceUnavailableError(error)) {
        Logger.error('Primary Gemini model request failed with a non-503 error.', {
          model,
          error,
        });

        throw error;
      }

      Logger.error('Primary Gemini model returned HTTP 503 (Service Unavailable).', {
        model,
        secondaryModel: modelSecondary || 'Not configured',
      });

      if (!modelSecondary || modelSecondary === model) {
        Logger.error('Secondary model fallback cannot be performed.', {
          reason: !modelSecondary
            ? 'No secondary model configured.'
            : 'Primary and secondary models are identical.',
        });

        throw error;
      }

      Logger.info('Switching to secondary Gemini model due to primary model HTTP 503.', {
        primaryModel: model,
        secondaryModel: modelSecondary,
      });

      const response = await this.generateForModel(ai, modelSecondary, imagePart, textPart);

      Logger.info('Secondary model request completed after primary model HTTP 503.', {
        model: modelSecondary,
      });

      return {
        response,
        modelUsed: modelSecondary,
      };
    }
  }

  /**
   * Extracts invoice data from an image.
   *
   * Fallback behavior:
   * - HTTP 503 from the primary model: try the secondary model once.
   * - Empty products from the primary model: try the secondary model once.
   * - Empty products from the secondary model: throw an error.
   * - Transient rate limits: retry with exponential backoff.
   */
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

    Logger.info('Initializing invoice extraction.', {
      primaryModel: model,
      secondaryModel: modelSecondary || 'Not configured',
      maxRetries,
    });

    if (!apiKey) {
      Logger.error('Invoice extraction aborted: Gemini API key is missing.');
      throw new Error('API key is required.');
    }

    if (!base64Image || !mimeType) {
      Logger.error('Invoice extraction aborted: Invalid image input.', {
        hasImageData: !!base64Image,
        mimeType: mimeType || 'Missing',
      });

      throw new Error('Invalid image input.');
    }

    const ai = new GoogleGenAI({ apiKey });

    const imagePart = {
      inlineData: {
        data: base64Image,
        mimeType,
      },
    };

    const textPart = {
      text: INVOICE_GENERATION_PROMPT,
    };

    Logger.info('Invoice image prepared for Gemini extraction.', {
      mimeType,
      imageSize: base64Image.length,
    });

    Logger.info('Starting invoice extraction process.', {
      primaryModel: model,
      secondaryModel: modelSecondary || 'Not configured',
      maxRetries,
      initialBackoffMs,
    });

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        Logger.info('Starting invoice extraction attempt.', {
          attempt: attempt + 1,
          totalAttempts: maxRetries,
          model: model,
        });

        const { response, modelUsed } = await this.generateWithFallback(
          ai,
          model,
          modelSecondary,
          imagePart,
          textPart,
        );

        Logger.info('Gemini response received.', {
          attempt: attempt + 1,
          modelUsed,
          response,
        });

        Logger.info('Gemini response', { response: response });

        if (!response?.text) {
          Logger.error('Gemini returned an empty response.', {
            attempt: attempt + 1,
            modelUsed,
          });

          throw new Error('Empty AI response.');
        }

        Logger.info('Parsing Gemini response into invoice data.', {
          modelUsed,
          responseLength: response.text.length,
        });

        let finalResponse = response;

        let parsed = JSON.parse(ApiUtility.sanitizeJson(response.text)) as InvoiceData;

        Logger.info('Gemini response successfully parsed.', {
          modelUsed,
          hasInvoiceNumber: !!parsed.invoiceNo,
          productCount: Array.isArray(parsed.products) ? parsed.products.length : 0,
          otherChargeCount: Array.isArray(parsed.otherCharges) ? parsed.otherCharges.length : 0,
        });

        // If the primary model returned no products, try the secondary model.
        // If the secondary model was already used, do not attempt it again.
        if (!Array.isArray(parsed.products) || parsed.products.length === 0) {
          Logger.error('Invoice validation failed: No products returned by Gemini.', {
            modelUsed,
            attempt: attempt + 1,
          });

          if (!modelSecondary || modelSecondary === modelUsed) {
            Logger.error(
              'Invoice extraction cannot continue because no fallback model is available.',
              {
                modelUsed,
              },
            );

            throw new Error('Products are required in the extracted data and were not found.');
          }

          Logger.info(
            'Retrying invoice extraction using secondary model because primary response contained no products.',
            {
              primaryModel: modelUsed,
              secondaryModel: modelSecondary,
            },
          );

          finalResponse = await this.generateForModel(ai, modelSecondary, imagePart, textPart);

          if (!finalResponse?.text) {
            Logger.error('Secondary Gemini model returned an empty response.', {
              modelSecondary,
            });

            throw new Error('Secondary model returned an empty AI response.');
          }

          Logger.info('Received response from secondary model. Parsing invoice data.', {
            modelSecondary,
            responseLength: finalResponse.text.length,
          });

          parsed = JSON.parse(ApiUtility.sanitizeJson(finalResponse.text)) as InvoiceData;

          Logger.info('Secondary model response successfully parsed.', {
            modelSecondary,
            hasInvoiceNumber: !!parsed.invoiceNo,
            productCount: Array.isArray(parsed.products) ? parsed.products.length : 0,
            otherChargeCount: Array.isArray(parsed.otherCharges) ? parsed.otherCharges.length : 0,
          });

          if (!Array.isArray(parsed.products) || parsed.products.length === 0) {
            Logger.error('Invoice extraction failed: Secondary model also returned no products.', {
              modelSecondary,
            });

            throw new Error(
              'Secondary model also returned no products. Invoice extraction failed.',
            );
          }

          Logger.info('Secondary model successfully extracted invoice products.', {
            modelSecondary,
            productCount: parsed.products.length,
          });
        }

        if (!parsed.invoiceNo) {
          Logger.error('Invoice validation failed: Invoice number is missing.', {
            modelUsed: finalResponse === response ? modelUsed : modelSecondary,
          });

          throw new Error('Invoice number is required in the extracted data and was not found.');
        }

        Logger.info('Invoice data passed initial validation.', {
          invoiceNo: parsed.invoiceNo,
        });

        const products = ApiUtility.attachIds<ProductItem>(
          ApiUtility.ensureArray<ProductItem>(parsed.products),
        );

        const otherCharges = ApiUtility.attachIds<OtherCharge>(
          ApiUtility.ensureArray<OtherCharge>(parsed.otherCharges),
        );

        Logger.info('Invoice line items processed.', {
          invoiceNo: parsed.invoiceNo,
          productCount: products.length,
          otherChargeCount: otherCharges.length,
        });

        const invoiceDate: InvoiceData = {
          ...parsed,
          products,
          otherCharges,
          remarks: ApiUtility.cleanRemarks(parsed.remarks, DISALLOWED_REMARKS),
        };

        const finalModelUsed = finalResponse === response ? modelUsed : modelSecondary;

        Logger.info('Invoice extraction completed successfully.', {
          invoiceNo: invoiceDate.invoiceNo,
          modelUsed: finalModelUsed,
          productCount: products.length,
          otherChargeCount: otherCharges.length,
        });

        return {
          invoiceDate,
          usageMetadata: finalResponse.usageMetadata,
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();

        Logger.error('Invoice extraction attempt failed.', {
          attempt: attempt + 1,
          totalAttempts: maxRetries,
          error: message,
        });

        // The fallback helper already attempted the secondary model
        // when the primary model returned HTTP 503.
        if (ApiUtility.isServiceUnavailableError(error)) {
          Logger.error('Invoice extraction stopped: Gemini returned HTTP 503.', {
            attempt: attempt + 1,
            reason: 'Secondary model fallback was already handled by the fallback function.',
          });

          throw error;
        }

        if (ApiUtility.isHardQuotaError(message)) {
          Logger.error('Invoice extraction stopped due to Gemini API quota exhaustion.', {
            attempt: attempt + 1,
          });

          throw error;
        }

        if (ApiUtility.isTransientRateLimitError(message) && attempt < maxRetries - 1) {
          const maxBackoffMs = 30_000;

          // Exponential backoff with full jitter.
          const backoff = Math.random() * Math.min(maxBackoffMs, initialBackoffMs * 2 ** attempt);

          Logger.info(
            'Transient rate limit detected. Waiting before retrying invoice extraction.',
            {
              attempt: attempt + 1,
              nextAttempt: attempt + 2,
              backoffMs: Math.round(backoff),
            },
          );

          await ApiUtility.delay(backoff);

          Logger.info('Backoff completed. Retrying invoice extraction.', {
            nextAttempt: attempt + 2,
          });

          continue;
        }

        Logger.error('Invoice extraction will not be retried.', {
          attempt: attempt + 1,
          reason: 'Error is not eligible for retry or maximum attempts reached.',
        });

        throw error;
      }
    }

    Logger.error('Invoice extraction failed after reaching the maximum retry limit.', {
      maxRetries,
    });

    throw new Error('Invoice extraction failed after retries.');
  }
}
