import type {
  FastifyInstance,
  FastifySchemaCompiler,
  FastifySerializerCompiler,
  FastifyTypeProvider,
} from 'fastify';
import { z } from 'zod';
import { HttpError } from './errors';

/**
 * Connects zod to Fastify.
 *
 * Fastify compiles a validator for each part of a route schema (body, querystring, params) and a
 * serializer for each response status. We hand it zod instead of JSON Schema:
 * - validator: `safeParse` the input; failures become a 400 `validation_error`;
 * - serializer: `parse` the handler's return value, which strips undeclared fields, then stringify.
 *
 * The type provider tells TypeScript that `request.body` etc. have the zod schema's output type.
 */
export interface ZodTypeProvider extends FastifyTypeProvider {
  validator: this['schema'] extends z.ZodType ? z.output<this['schema']> : unknown;
  serializer: this['schema'] extends z.ZodType ? z.input<this['schema']> : unknown;
}

function asZod(schema: unknown, where: string): z.ZodType {
  if (schema instanceof z.ZodType) return schema;
  throw new Error(`Route schema for ${where} must be a zod schema`);
}

export const validatorCompiler: FastifySchemaCompiler<unknown> = ({ schema, httpPart, url }) => {
  const zodSchema = asZod(schema, `${url} ${httpPart ?? ''}`);
  return (data: unknown) => {
    const result = zodSchema.safeParse(data);
    if (result.success) return { value: result.data };
    const details = result.error.issues
      .map((issue) => `${[httpPart, ...issue.path].filter(Boolean).join('.')}: ${issue.message}`)
      .join('; ');
    return { error: new HttpError(400, 'validation_error', details) };
  };
};

export const serializerCompiler: FastifySerializerCompiler<unknown> = ({ schema, url }) => {
  const zodSchema = asZod(schema, `${url} response`);
  return (data: unknown) => JSON.stringify(zodSchema.parse(data));
};

/**
 * A body that may be left out entirely. Fastify hands an empty body to the validator as `null`; this
 * treats it as `{}`, so the schema's defaults apply (e.g. POST /rotate-secret with no body).
 */
export function optionalBody<T extends z.ZodType>(schema: T) {
  return z.preprocess((value) => value ?? {}, schema);
}

export function installZod(app: FastifyInstance): void {
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
}
