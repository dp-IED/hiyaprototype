import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import type { OpenAIFunctionObject } from './tsdoc-extractor';

/**
 * Convert JSON Schema to Zod schema
 */
function jsonSchemaToZod(schema: OpenAIFunctionObject['parameters']): z.ZodObject<any> {
  const shape: Record<string, z.ZodTypeAny> = {};
  
  for (const [key, prop] of Object.entries(schema.properties)) {
    let zodType: z.ZodTypeAny;
    
    switch (prop.type) {
      case 'string':
        if (prop.enum && prop.enum.length > 0) {
          zodType = z.enum(prop.enum as [string, ...string[]]);
        } else {
          zodType = z.string();
        }
        break;
      case 'number':
        zodType = z.coerce.number();
        break;
      case 'boolean':
        // Coerce string booleans to actual booleans (handles "true"/"false" strings)
        zodType = z.union([
          z.boolean(),
          z.string().transform((val) => val === 'true' || val === '1'),
        ]).pipe(z.boolean());
        break;
      case 'array':
        zodType = z.array(z.any());
        break;
      default:
        zodType = z.any();
    }
    
    if (prop.description) {
      zodType = zodType.describe(prop.description);
    }
    
    if (!schema.required.includes(key)) {
      zodType = zodType.optional();
    }
    
    shape[key] = zodType;
  }
  
  // If no properties, create a schema that accepts null/undefined and defaults to empty object
  if (Object.keys(shape).length === 0) {
    return z.object({}).nullish().transform(val => val ?? {});
  }
  
  return z.object(shape);
}

/**
 * Parse function name to extract route path and HTTP method
 * e.g., "agent_create_post" -> ["/api/agent/create", "POST"]
 */
function parseFunctionName(name: string): [string, string] {
  const parts = name.split('_');
  const method = parts.pop()!.toUpperCase();
  const route = '/api/' + parts.join('/');
  return [route, method];
}

/**
 * Truncate large response objects to prevent token limit errors
 */
function truncateLargeResponse(data: any, maxSize: number = 3000): any {
  if (typeof data !== 'object' || data === null) {
    return data;
  }

  if (Array.isArray(data)) {
    // For arrays, keep first few items and add summary
    const maxItems = 10;
    if (data.length <= maxItems) {
      return data.map(item => truncateLargeResponse(item, maxSize));
    }
    
    const truncated = data.slice(0, maxItems).map(item => truncateLargeResponse(item, maxSize));
    return {
      items: truncated,
      _summary: `Array with ${data.length} total items (showing first ${maxItems})`,
      _truncated: true,
    };
  }

  // For objects, recursively truncate large properties
  const result: any = {};
  
  for (const [key, value] of Object.entries(data)) {
    if (Array.isArray(value)) {
      // Truncate large arrays
      result[key] = truncateLargeResponse(value, maxSize);
    } else if (typeof value === 'string' && value.length > 200) {
      // Truncate very long strings
      result[key] = value.substring(0, 200) + '... (truncated)';
    } else if (typeof value === 'object' && value !== null) {
      result[key] = truncateLargeResponse(value, maxSize);
    } else {
      result[key] = value;
    }
  }
  
  return result;
}

/**
 * Convert OpenAI function object to Mastra tool
 */
export function createToolFromFunctionObject(
  funcObj: OpenAIFunctionObject,
  baseUrl: string
) {
  const [routePath, method] = parseFunctionName(funcObj.name);
  const zodSchema = jsonSchemaToZod(funcObj.parameters);
  
  return createTool({
    id: funcObj.name,
    description: funcObj.description,
    inputSchema: zodSchema,
    outputSchema: z.any(),
    execute: async ({ context }) => {
      const url = new URL(routePath, baseUrl);
      
      const options: RequestInit = {
        method: method,
        headers: {
          'Content-Type': 'application/json',
        },
      };
      
      // Handle GET requests (query params)
      if (method === 'GET') {
        Object.entries(context || {}).forEach(([key, value]) => {
          if (value !== undefined && value !== null) {
            url.searchParams.append(key, String(value));
          }
        });
      } else {
        // Handle POST/PUT/DELETE (request body)
        options.body = JSON.stringify(context || {});
      }
      
      const response = await fetch(url.toString(), options);
      
      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`API request failed: ${response.status} ${response.statusText} - ${errorText}`);
      }
      
      const data = await response.json();
      
      // Truncate large responses to prevent token limit errors
      // Check if response is too large (over ~3000 characters when stringified)
      const responseStr = JSON.stringify(data);
      const MAX_RESPONSE_SIZE = 3000;
      
      if (responseStr.length > MAX_RESPONSE_SIZE) {
        // For large responses, return a summarized version
        const truncated = truncateLargeResponse(data, MAX_RESPONSE_SIZE);
        return truncated;
      }
      
      return data;
    },
  });
}

