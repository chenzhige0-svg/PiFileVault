export class ExtractorError extends Error {
  readonly code: "SPAWN" | "TIMEOUT" | "EXIT" | "PARSE";

  constructor(code: ExtractorError["code"], message: string) {
    super(message);
    this.name = "ExtractorError";
    this.code = code;
  }
}
