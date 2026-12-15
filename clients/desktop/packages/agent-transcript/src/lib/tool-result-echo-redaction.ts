// Keep the existing subpath compatible; input and echo masking share one module.
export {
  isToolResultEchoTool,
  isToolResultTextEchoTool,
  redactToolCallInputValue,
  redactToolResultEcho,
  redactToolResultOutput,
  redactToolResultText,
} from './tool-call-input-redaction';
