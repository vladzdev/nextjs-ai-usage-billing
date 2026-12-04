import { streamText } from "ai";

/**
 * Compile-only contract check for the AI SDK 7.1 streaming callbacks used by
 * the article. This function is never executed by CI; it verifies the API
 * shape without making a provider request.
 */
export function compileStreamingCallbackTypes(prompt: string) {
  return streamText({
    model: "openai/gpt-6-astra",
    prompt,
    maxRetries: 0,
    streamRetries: 0,
    prepareStep: async ({ stepNumber }) => {
      void stepNumber;
    },
    onStepEnd: async (step) => {
      void step.stepNumber;
      void step.text;
      void step.usage;
    },
    onStepError: async (step) => {
      void step.stepNumber;
      void step.error;
    },
    onAbort: async (event) => {
      void event.reason;
    },
    onEnd: async (result) => {
      void result.steps;
      void result.text;
      void result.finishReason;
    },
  });
}
