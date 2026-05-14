/*
 * AI SERVICE
 * - Communicates with AI team's API Endpoints
 * - This service acts as a bridge between Express backend and the AI team's endpoint
 *
 *   1. Send image to AI prediction endpoint
 *   2. Send questions to RAG chat endpoint
 *   3. Handle API errors and timeouts
 *   4. Transform AI responses into our format
 */

// IMPORT THIS FIRST - loads .env
import "../config/env.config.js";
import axios, { AxiosError } from "axios";
import FormData from "form-data";
import { AIAnalyzeResponse, AIChatResponse } from "../types/response.types.js";
import { logger } from "../utils/logger.utils.js";
import { AppError } from "../middleware/error.middleware.js";

/*
 * AI SERVICE CLASS
 * -Can store configuration (URLs, API keys)
 * -Can have private methods
 * -Easier to test with dependency injection
 */
class AIService {
  private readonly predictUrl: string;
  private readonly chatUrl: string;
  private readonly apiKey: string | undefined;
  private readonly timeout: number = 80000; // 80 Second default timeout
  private readonly useMockData: boolean; // 🆕 Mock mode flag

  // Constructor
  // Runs when we create a new instance: new AIService()
  constructor() {
    // Load API URLs from environment variable
    this.predictUrl =
      process.env.AI_PREDICT_URL || "http://localhost:5000/predict";
    this.chatUrl = process.env.AI_CHAT_URL || "http://localhost:5000/chat";
    this.apiKey = process.env.AI_API_KEY;
    // 🆕 Enable mock mode if AI_MOCK_MODE is true
    this.useMockData = process.env.AI_MOCK_MODE === "true";

    // 🔍 Debug logging
    console.log("=== AI SERVICE INITIALIZATION ===");
    console.log("AI_MOCK_MODE from env:", process.env.AI_MOCK_MODE);
    console.log("useMockData:", this.useMockData);
    console.log("predictUrl:", this.predictUrl);
    console.log("chatUrl:", this.chatUrl);
    console.log("=================================");

    // Log configuration on startup (helps debugging)
    logger.info("AI Service initialized");
    logger.info(`Mock Mode: ${this.useMockData ? "ENABLED" : "DISABLED"}`);
    logger.debug(`Predict URL: ${this.predictUrl}`);
    logger.debug(`Chat URL: ${this.chatUrl}`);
  }

  /*
   * ANALYZE IMAGE
   * - Sends image to AI team's prediction endpoint
   * @param imageBuffer - The image data as Buffer (from multer)
   * @param fileName - Original file name
   * @param mimeType - File MIME type (image/jpeg, image/png, etc.)
   * @param consentId - User's consent ID for tracking
   * @returns AI prediction response
   *
   * Flow:
   * 1. Create FormData with image
   * 2. Send POST request to AI endpoint
   * 3. Wait for response (with timeout)
   * 4. Return parsed response
   * 5. Handle errors gracefully
   */

  async analyzeImage(
    imageBuffer: Buffer,
    fileName: string,
    mimeType: string,
    consentId: string,
  ): Promise<AIAnalyzeResponse> {
    // 🆕 MOCK MODE: Return simulated response for testing
    if (this.useMockData) {
      logger.info("🧪 Mock Mode Active: Returning simulated AI response");
      return this.getMockAnalysisResponse(fileName, consentId);
    }

    try {
      logger.info(
        `Sending image to FastAPI service for analysis (Consent: ${consentId})`,
      );

      /*
       * CREATE FORMDATA
       * - AI team expects multipart/form-data (standard for file upload)
       *   - Allows sending file + metadata together
       *
       *   FormData structure:
       *   {
       *  	image: <binary file data>,
       *  	consentId: "uuid-string",
       *  	timestamp: "ISO-timestamp"
       *   }
       */
      const formData = new FormData();

      // Append image file
      formData.append("image", imageBuffer, {
        filename: fileName,
        contentType: mimeType,
      });
      // Append metadata
      formData.append("consentId", consentId);
      formData.append("timestamp", new Date().toISOString());

      // Call FastAPI
      const response = await axios.post(
        this.predictUrl, // Where to send
        formData, // What to send
        {
          // Request Configuration
          headers: {
            // FormData automatically sets Content-Type with boundary
            ...formData.getHeaders(),

            /*
             * Add API key if configured
             * Some AI APIs requires authentication
             * Example header: "X-API-Key: my-key-here"
             */
            ...(this.apiKey && { "X-API-Key": this.apiKey }),
          },
          /*
           * Timeout in milliseconds
           * Set : 30 seconds
           */
          timeout: this.timeout,

          /*
           * Validate Response Status
           * By default, axios only rejects on network errors
           * This make it reject on any non-2XX status code
           */
          validateStatus: (status) => status >= 200 && status < 300,
        },
      );

      const fastApiResponse = response.data;

      // ✅ Handle OOD rejection from Python before touching prediction
      if (!fastApiResponse.success || fastApiResponse.is_ood) {
        throw new AppError(
          "No clear skin lesion detected. Please try again or consult a dermatologist.",
          400,
          {
            reason: fastApiResponse.reason,
            confidence: fastApiResponse.confidence,
            recommendation: fastApiResponse.recommendation,
          }
        );
      }

      // Transform FastAPI response to our AIAnalyzeResponse format
      const transformedResponse: AIAnalyzeResponse = {
        success: fastApiResponse.success,
        prediction: {
          condition: fastApiResponse.prediction.condition,
          confidence: fastApiResponse.prediction.confidence,
          top_predictions: fastApiResponse.prediction.top_predictions.map(
            (pred: any) => ({
              label: pred.condition,
              confidence: pred.confidence,
            }),
          ),
          processing_time: fastApiResponse.metadata?.processing_time || null,
        },
        metadata: {
          model_version:
            fastApiResponse.prediction.top_class || "fastapi-skinnet-v1",
          processing_time: fastApiResponse.metadata?.processing_time || null,
        },
      };

      /*
       * LOG SUCCESS
       * - Helps track successful requests
       * - Include processing time if AI team provides it
       */
      logger.info("FastAPI prediction successful", {
        consentId,
        condition: transformedResponse.prediction.condition,
        confidence: transformedResponse.prediction.confidence,
        severity: fastApiResponse.prediction.severity_label,
      });

      // Return the AI response
      return transformedResponse;
    } catch (error) {
      /*
       * ERROR HANDLING
       * Different types of errors need different handling:
       * 1. Network errors (can't reach AI server)
       * 2. Timeout errors (took too long)
       * 3. HTTP errors (4xx, 5xx status codes)
       * 4. Unknown errors
       */
      logger.error("AI analysis failed", error);

      /**
       * Check if it's an Axios error
       *
       * AxiosError has special properties:
       * - response: The HTTP response (if received)
       * - request: The request that was sent
       * - code: Error code (ECONNREFUSED, ETIMEDOUT, etc.)
       */
      if (axios.isAxiosError(error)) {
        const axiosError = error as AxiosError;

        /*
         * TIMEOUT ERROR
         * Request took longer than timeout limit
         * User should know processing is taking too long
         */
        if (axiosError.code === "ECONNABORTED") {
          throw new AppError(
            "AI analysis timed out. Please try again with different image.",
            504, // 504 Gateway Timeout
            { reason: "Request timeout", timeout: this.timeout },
          );
        }

        /**
         * CONNECTION ERROR
         *
         * Can't reach AI server
         * Possible reasons:
         * - AI server is down
         * - Wrong URL
         * - Network issues
         */
        if (axiosError.code === "ECONNREFUSED") {
          throw new AppError(
            "AI service is currently unavailable. Please try again later.",
            503,
            { reason: "Cannot connect to AI service" },
          );
        }

        /**
         * HTTP ERROR RESPONSE
         *
         * AI server responded but with an error status
         * Examples: 400 Bad Request, 500 Internal Server Error
         */
        if (axiosError.response) {
          const status = axiosError.response?.status;
          const data = axiosError.response?.data as any;

          /*
           * EXTRACT ERROR MESSAGE SAFELY - ✅ FIXED
           * Try multiple common error message formats:
           * 1. data.message
           * 2. data.error
           * 3. Stringified data
           * 4. Fallback to generic message
           */
          const errorMessage =
            data?.message ||
            data?.error ||
            data?.detail ||
            (typeof data === "string" ? data : "Analysis failed");

          throw new AppError(`AI service error: ${errorMessage}`, status, {
            aiResponse: data,
          });
        }
      }

      /*
       * UNKNOWN ERROR
       * Something unexpected happened
       */
      throw new AppError("An unexpected error occurred during analysis.", 500, {
        originalError: error instanceof Error ? error.message : "Unknown Error",
      });
    }
  }

  /**
   * CHAT WITH RAG
   *
   * Sends question to AI team's RAG (Retrieval-Augmented Generation) endpoint
   *
   * @param disease - The identified disease name (for context)
   * @param question - User's question about the disease
   * @param consentId - User's consent ID (optional for tracking)
   * @returns AI chat response with answer and sources
   *
   * Flow:
   * 1. Create JSON payload with disease + question
   * 2. Send POST request to RAG endpoint
   * 3. Receive contextualized answer
   * 4. Return answer with sources
   */

  async chatWithRAG(
    disease: string,
    question: string,
    consentId?: string,
  ): Promise<AIChatResponse> {
    // Real RAG implementation will be added here
    try {
      logger.info(`Sending chat request to RAG service`, {
        disease,
        consentId,
      });

      const response = await axios.post<AIChatResponse>(
        this.chatUrl,
        {
          disease,
          question,
          assessmentId: consentId || "temp-session",
          consentId: consentId || "temp-consent",
        },
        {
          headers: {
            "Content-Type": "application/json",
            ...(this.apiKey && { "X-API-Key": this.apiKey }),
          },
          timeout: this.timeout,
        },
      );

      logger.info("RAG chat successful", {
        disease,
        answerLength: response.data.answer?.length,
        sources: response.data.sources?.length,
      });

      return response.data;
    } catch (error) {
      logger.error("RAG chat failed", error);

      // Similar error handling as analyzeImage
      if (axios.isAxiosError(error)) {
        const axiosError = error as AxiosError;

        if (axiosError.code === "ECONNABORTED") {
          throw new AppError("Chat request timed out. Please try again.", 504, {
            reason: "Request timeout",
          });
        }

        if (axiosError.code === "ECONNREFUSED") {
          throw new AppError("Chat service is currently unavailable.", 503, {
            reason: "Cannot connect to RAG service",
          });
        }

        if (axiosError.response) {
          const status = axiosError.response.status;
          const data = axiosError.response.data as any;

          const errorMessage =
            data?.message ||
            data?.error ||
            (typeof data === "string" ? data : "Chat failed");

          throw new AppError(`Chat service error: ${errorMessage}`, status, {
            ragResponse: data,
          });
        }
      }

      throw new AppError("Unexpected error in RAG chat", 500, {
        originalError: error instanceof Error ? error.message : "Unknown Error",
      });
    }
  }

  /*
   * HEALTH CHECK (Optional but useful)
   * Ping the AI service to check if it's alive
   * Can be used for monitoring or startup checks
   */

  async healthCheck(): Promise<boolean> {
    try {
      // Try to reach the predict endpoint with a HEAD request
      await axios.head(this.predictUrl, { timeout: 5000 });
      return true;
    } catch (error) {
      logger.warn("AI service health check failed", error);
      return false;
    }
  }

  // =================================================================
  // 🆕 MOCK MODE METHODS (For testing before AI team is ready)
  // =================================================================

  /**
   * Generate mock AI analysis response
   * Simulates what the AI team's prediction API will return
   *
   * @param fileName - Original file name (for logging)
   * @param consentId - Consent ID (for logging)
   * @returns Simulated AIAnalyzeResponse
   */
  private getMockAnalysisResponse(
    fileName: string,
    consentId: string,
  ): AIAnalyzeResponse {
    // Simulate processing delay (200-500ms)
    const processingTime = Math.floor(Math.random() * 300) + 200;

    // List of test diseases from HAM10000 dataset
    const mockDiseases = [
      "eczema",
      "psoriasis",
      "acne",
      "dermatitis",
      "rosacea",
      "fungal_infection",
      "melanocytic_nevi", // From HAM10000
      "basal_cell_carcinoma", // From HAM10000
    ];

    // Randomly select a disease
    const randomIndex = Math.floor(Math.random() * mockDiseases.length);
    const primaryDisease = mockDiseases[randomIndex];

    // Generate random confidence (between 0.65 and 0.95)
    const primaryConfidence = 0.65 + Math.random() * 0.3;

    // Generate top 3 predictions (using 'label' as per AIPrediction type)
    const topPredictions = [
      {
        label: primaryDisease,
        confidence: parseFloat(primaryConfidence.toFixed(2)),
      },
      {
        label: mockDiseases[(randomIndex + 1) % mockDiseases.length],
        confidence: parseFloat((primaryConfidence - 0.15).toFixed(2)),
      },
      {
        label: mockDiseases[(randomIndex + 2) % mockDiseases.length],
        confidence: parseFloat((primaryConfidence - 0.25).toFixed(2)),
      },
    ];

    logger.info(`🧪 Mock Prediction Generated`, {
      fileName,
      consentId,
      disease: primaryDisease,
      confidence: `${(primaryConfidence * 100).toFixed(1)}%`,
      processingTime: `${processingTime}ms`,
    });

    return {
      success: true,
      prediction: {
        condition: primaryDisease,
        confidence: parseFloat(primaryConfidence.toFixed(2)),
        top_predictions: topPredictions,
        processing_time: processingTime,
      },
      metadata: {
        model_version: "mock-cnn-v1.0-ham10000",
        processing_time: processingTime,
      },
    };
  }

  /**
   * Generate mock RAG chat response
   * Simulates what the RAG endpoint will return
   *
   * @param disease - Disease name
   * @param question - User's question
   * @param consentId - Optional consent ID
   * @returns Simulated AIChatResponse
   */
  private getMockChatResponse(
    disease: string,
    question: string,
    consentId?: string,
  ): AIChatResponse {
    const processingTime = Math.floor(Math.random() * 300) + 100;

    logger.info(`🧪 Mock RAG Response Generated`, {
      disease,
      questionLength: question.length,
      consentId,
      processingTime: `${processingTime}ms`,
    });

    // Generate contextual mock answer
    const mockAnswer =
      `**Mock RAG Response for ${disease}**\n\n` +
      `Your question: "${question}"\n\n` +
      `This is a simulated response. In production, this will be replaced with:\n` +
      `- Detailed medical information from research papers\n` +
      `- Evidence-based treatment recommendations\n` +
      `- Citations from HAM10000 dataset documentation\n` +
      `- Contextualized answers based on your specific condition\n\n` +
      `*Note: Please consult a healthcare professional for actual medical advice.*`;

    return {
      success: true,
      answer: mockAnswer,
      sources: [
        "HAM10000 Dataset Documentation - Harvard Dataverse",
        `${disease} Research Paper - PubMed Central`,
        "Dermatology Clinical Guidelines - WHO",
      ],
      context: `Mock context for ${disease}`,
    };
  }

  // Class End
}

/*
 * EXPORT SINGLETON INSTANCE
 *
 * Why singleton?
 * - Only need one instance
 * - Configuration loaded once
 * - Can be imported anywhere: import { aiService } from '...'
 *
 * Usage in controllers:
 * import { aiService } from '../services/ai.service';
 * const result = await aiService.analyzeImage(...);
 */
export const aiService = new AIService();
