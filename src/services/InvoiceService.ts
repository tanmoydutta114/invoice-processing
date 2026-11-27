import { Request, Response } from 'express';
import { GoogleStorageController } from '../controllers/GoogleStorageController.js';
import { InvoiceController } from '../controllers/InvoiceController.js';
import {
  InvoiceProcessingRequestBody,
  InvoiceProcessingResponse,
  InvoiceProcessingResponseBody,
  ProcessFromGcsOptions,
} from '../types/types.js';
import { GeminiService } from './GeminiService.js';
import EnvConfig from '../utility/AppEnv.js';
import { Logger } from '../utility/Logger.js';

export class InvoiceService {
  static async processInvoiceFromGCPBucket(
    fileUrl: string,
    options: ProcessFromGcsOptions,
  ): Promise<InvoiceProcessingResponse> {
    const startTime = Date.now();

    if (!fileUrl) {
      Logger.error('Invoice processing aborted: GCS file URL is missing.');
      throw new Error('GCS file URL is required.');
    }

    Logger.info('========== INVOICE PROCESSING STARTED ==========', {
      fileUrl,
    });

    try {
      // Step 1: Download invoice from Google Cloud Storage
      Logger.info('Step 1/5: Starting invoice file download from GCS.');

      const { downloadFileAsBase64 } = new GoogleStorageController();

      const { base64, mimeType } = await downloadFileAsBase64(fileUrl);

      Logger.info('Step 1/5: Invoice file downloaded successfully.', {
        mimeType,
        fileSize: base64.length,
      });

      // Step 2: Extract invoice data using Gemini
      Logger.info('Step 2/5: Starting invoice data extraction using Gemini.', {
        primaryModel: EnvConfig.geminiModel,
        secondaryModel: EnvConfig.geminiSecondaryModel || 'Not configured',
      });

      const { invoiceDate: extractedRawInvoice, usageMetadata } =
        await GeminiService.extractInvoiceData(base64, mimeType, {
          apiKey: EnvConfig.geminiApiKey,
          model: EnvConfig.geminiModel,
          modelSecondary: EnvConfig.geminiSecondaryModel,
        });

      Logger.info('Step 2/5: Gemini invoice extraction completed successfully.', {
        invoiceNo: extractedRawInvoice.invoiceNo,
        productCount: extractedRawInvoice.products?.length || 0,
        otherChargeCount: extractedRawInvoice.otherCharges?.length || 0,
        hasInvoiceDate: !!extractedRawInvoice.invoiceDate,
      });

      Logger.info('Gemini API usage information received.', {
        usageMetadata,
      });

      // Step 3: Apply QR-based auto-correction
      Logger.info('Step 3/5: Starting invoice QR-based auto-correction.', {
        invoiceNo: extractedRawInvoice.invoiceNo,
      });

      const processedInvoice = InvoiceController.autoCorrectFromQR(extractedRawInvoice);

      Logger.info('Step 3/5: Invoice QR-based auto-correction completed.', {
        invoiceNo: processedInvoice.invoiceNo,
        productCount: processedInvoice.products?.length || 0,
      });

      // Step 4: Verify invoice authenticity
      Logger.info('Step 4/5: Starting invoice authenticity verification.', {
        invoiceNo: processedInvoice.invoiceNo,
      });

      const verifiedInvoice = await InvoiceController.verifyInvoiceAuthenticity(processedInvoice);

      Logger.info('Step 4/5: Invoice authenticity verification completed.', {
        invoiceNo: processedInvoice.invoiceNo,
        verificationStatus: verifiedInvoice.status,
        verificationError: verifiedInvoice.error || null,
      });

      // Step 5: Prepare final response
      Logger.info('Step 5/5: Preparing invoice processing response.', {
        invoiceNo: processedInvoice.invoiceNo,
      });

      const response = {
        extractedRawInvoice,
        processedInvoice,
        verifiedInvoice,
        usageMetadata,
        verificationStatus: verifiedInvoice.status,
        warning: verifiedInvoice.status !== 'VALID' ? verifiedInvoice.error : null,
        QRMismatch: verifiedInvoice.status === 'QR_MISMATCH',
      };

      Logger.info('========== INVOICE PROCESSING COMPLETED ==========', {
        invoiceNo: processedInvoice.invoiceNo,
        verificationStatus: verifiedInvoice.status,
        productCount: processedInvoice.products?.length || 0,
        processingTimeMs: Date.now() - startTime,
      });

      return response;
    } catch (error) {
      Logger.error('========== INVOICE PROCESSING FAILED ==========', {
        fileUrl,
        processingTimeMs: Date.now() - startTime,
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });

      throw error;
    }
  }

  static async testServer(req: Request, res: Response) {
    Logger.info('Health check endpoint called.');

    try {
      const response = {
        isSuccess: true,
        message: 'Server is running and test endpoint is working!',
      };

      Logger.info('Health check completed successfully.');

      return res.status(200).json(response);
    } catch (err) {
      Logger.error('Health check endpoint failed.', {
        error: err instanceof Error ? err.message : String(err),
      });

      return res.status(500).json({
        isSuccess: false,
        error: 'Internal server error',
        details: err,
      });
    }
  }

  static async processInvoices(req: Request, res: Response) {
    const requestStartTime = Date.now();

    const invoicePath: InvoiceProcessingRequestBody = req.body as InvoiceProcessingRequestBody;

    Logger.info('Invoice processing API request received.', {
      hasFileUrl: !!invoicePath?.fileUrl,
      hasOptions: !!invoicePath?.options,
    });

    if (!invoicePath?.fileUrl) {
      Logger.error('Invoice processing request rejected: File URL is missing or invalid.');

      return res.status(400).json({
        isSuccess: false,
        error: 'Invoice path file URL is missing or invalid',
        details: invoicePath,
      });
    }

    try {
      Logger.info('Starting invoice processing API request.');

      const response = await InvoiceService.processInvoiceFromGCPBucket(
        invoicePath.fileUrl,
        invoicePath.options,
      );

      const invoiceProcessingResponseBody: InvoiceProcessingResponseBody = {
        isSuccess: true,
        data: response,
      };

      Logger.info('Invoice processing API request completed successfully.', {
        invoiceNo: response.processedInvoice?.invoiceNo,
        verificationStatus: response.verificationStatus,
        processingTimeMs: Date.now() - requestStartTime,
      });

      return res.status(200).json(invoiceProcessingResponseBody);
    } catch (err) {
      Logger.error('Invoice processing API request failed.', {
        fileUrl: invoicePath.fileUrl,
        processingTimeMs: Date.now() - requestStartTime,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });

      return res.status(500).json({
        isSuccess: false,
        error: 'Failed to process invoice',
        details: {
          message: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        },
      });
    }
  }
}
