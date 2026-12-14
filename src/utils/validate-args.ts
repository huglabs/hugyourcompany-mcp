import { Ajv, type ValidateFunction } from 'ajv';

interface ToolSchema {
  name: string;
  inputSchema: object;
}

const ajv = new Ajv({ strict: false, coerceTypes: false, allErrors: false });
const validators = new Map<string, ValidateFunction>();

export function compileToolSchemas(tools: readonly ToolSchema[]): void {
  validators.clear();
  for (const tool of tools) {
    validators.set(tool.name, ajv.compile(tool.inputSchema));
  }
}

export function validateArgs(name: string, args: unknown): string | null {
  const validate = validators.get(name);
  if (!validate) return `${name}: unknown tool`;
  if (validate(args ?? {})) return null;
  const err = validate.errors?.[0];
  if (!err) return `${name}: invalid arguments`;
  const missing = (err.params as { missingProperty?: string }).missingProperty;
  const extra = (err.params as { additionalProperty?: string }).additionalProperty;
  const field =
    missing ?? extra ?? (err.instancePath.replace(/^\//, '').replace(/\//g, '.') || name);
  return `${field}: ${err.message ?? 'invalid'}`;
}
