/**
 * Parse `.env` text into `{ values, errors }`.
 * @param {string} text
 */
export function parseEnv(text) {
  void text;
  throw new Error("Not implemented");
}

/**
 * Validate parsed env values against a schema.
 * @param {Record<string, string>} values
 * @param {Record<string, object>} schema
 * @param {{ strict?: boolean }} [options]
 */
export function validateEnv(values, schema, options = {}) {
  void values;
  void schema;
  void options;
  throw new Error("Not implemented");
}
