export class LlmError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LlmError";
  }
}

export class LlmProviderError extends LlmError {
  readonly status?: number;
  readonly responseBody?: string;

  public constructor(
    message: string,
    options: ErrorOptions & { readonly status?: number; readonly responseBody?: string } = {},
  ) {
    super(message, options);
    this.name = "LlmProviderError";
    if (options.status !== undefined) {
      this.status = options.status;
    }
    if (options.responseBody !== undefined) {
      this.responseBody = options.responseBody;
    }
  }
}

export class StructuredOutputError extends LlmError {
  readonly rawText: string;

  public constructor(message: string, rawText: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StructuredOutputError";
    this.rawText = rawText;
  }
}
