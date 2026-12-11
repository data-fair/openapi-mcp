import type { JsonSchema } from '../types.ts'

const localized: JsonSchema = {
  oneOf: [
    { type: 'string' },
    { type: 'object', additionalProperties: { type: 'string' }, minProperties: 1 }
  ]
}
/** The Agent Skills description limit, per locale. */
const shortLocalized: JsonSchema = {
  oneOf: [
    { type: 'string', maxLength: 1024 },
    { type: 'object', additionalProperties: { type: 'string', maxLength: 1024 }, minProperties: 1 }
  ]
}
const annotations: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: { readOnlyHint: { type: 'boolean' }, destructiveHint: { type: 'boolean' }, idempotentHint: { type: 'boolean' }, openWorldHint: { type: 'boolean' } }
}

const security: JsonSchema = {
  type: 'array',
  items: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } }
}

const read: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['operation'],
  properties: {
    operation: { type: 'string' },
    field: { type: 'string', pattern: '^(/[^/]+)+$' },
    schemaOperation: { type: 'string' }
  }
}

export const paramOverrideSchema: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', pattern: '^[a-zA-Z_][a-zA-Z0-9_]*$' },
    description: localized,
    exclude: { type: 'boolean' },
    default: {},
    maximum: { type: 'number' },
    enum: { type: 'array', minItems: 1 },
    required: { type: 'boolean' }
  }
}

export const rootSchema: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    skills: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'description'],
        // a body is inline or linked, never both
        not: { properties: { href: true, body: true }, required: ['href', 'body'] },
        properties: {
          // The MCP skills extension requires `name` to equal the last URI segment and
          // delegates its format to the Agent Skills specification.
          name: { type: 'string', pattern: '^[a-z0-9]+(-[a-z0-9]+)*$', maxLength: 64 },
          description: shortLocalized,
          href: localized,
          body: localized,
          tools: { type: 'array', items: { type: 'string' } },
          activation: { type: 'string', enum: ['always', 'opt-in'] }
        }
      }
    }
  }
}

export const tagSchema: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: { guide: localized }
}

export const operationSchema: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', pattern: '^[a-z0-9_]+$' },
    title: localized,
    description: localized,
    examples: { type: 'array', items: { type: 'object' } },
    annotations,
    params: { type: 'object', additionalProperties: paramOverrideSchema },
    fixed: { type: 'object' },
    body: { enum: ['flat', 'compact'] },
    bodyFields: { type: 'array', items: { type: 'string' }, minItems: 1, uniqueItems: true },
    bodyRequired: { type: 'array', items: { type: 'string' }, minItems: 1, uniqueItems: true },
    response: {
      type: 'object',
      additionalProperties: false,
      properties: {
        rows: { type: 'string', pattern: '^/[^/]+$' },
        concise: { type: 'array', items: { type: 'string' }, minItems: 1 },
        detailed: { oneOf: [{ const: true }, { type: 'array', items: { type: 'string' }, minItems: 1 }] },
        selectParam: { type: 'string' },
        hints: { type: 'string', pattern: '^(/[^/]+)+$' },
        file: { const: true },
        image: { type: 'string', pattern: '^(/[^/]+)+$' },
        text: { type: 'string', pattern: '^(/[^/]+)+$' }
      }
    },
    labels: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'operation', 'field'],
        properties: {
          name: { type: 'string', pattern: '^[a-zA-Z_][a-zA-Z0-9_]*$' },
          operation: { type: 'string' },
          field: { type: 'string', pattern: '^(/[^/]+)+$' },
          description: localized
        }
      }
    },
    editor: {
      oneOf: [
        { const: true },
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            schemaOperation: { type: 'string' },
            schemaParams: { type: 'object' },
            readOperation: { type: 'string' },
            readParams: { type: 'object' },
            label: read,
            live: read
          }
        }
      ]
    },
    before: read,
    after: read,
    live: {
      ...read,
      properties: { ...read.properties, body: { type: 'string', pattern: '^(/[^/]+)+$' } }
    },
    security
  }
}

export const propertySchema: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: { hint: localized, exclude: { type: 'boolean' } }
}
