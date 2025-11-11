import { Agent } from '@mastra/core/agent';
import { Memory } from '@mastra/memory';
import { LibSQLStore } from '@mastra/libsql';
import { ElevenLabsVoice } from '@mastra/voice-elevenlabs';
import { scanAppRouterRoutes } from './route-scanner';
import { extractTSDocFromFile, convertToOpenAIFunction, type OpenAIFunctionObject } from './tsdoc-extractor';
import { createToolFromFunctionObject } from './generate-tools-from-functions';
import path from 'path';
import { stat, mkdir, readFile, writeFile } from 'fs/promises';
import { createHash } from 'crypto';

interface GenerateAgentOptions {
  projectPath: string;
  baseUrl?: string;
  agentName?: string;
  agentInstructions?: string;
  onProgress?: (message: string) => void;
}

/**
 * Group endpoints by category based on function name prefix
 */
function groupEndpointsByCategory(functionObjects: OpenAIFunctionObject[]): Array<{
  name: string;
  endpoints: Array<{ name: string; description: string }>;
}> {
  const categories = new Map<string, Array<{ name: string; description: string }>>();

  for (const funcObj of functionObjects) {
    // Extract category from function name (e.g., "calls_active_get" -> "calls")
    const parts = funcObj.name.split('_');
    const category = parts[0] || 'general';

    if (!categories.has(category)) {
      categories.set(category, []);
    }

    categories.get(category)!.push({
      name: funcObj.name,
      description: funcObj.description,
    });
  }

  return Array.from(categories.entries()).map(([name, endpoints]) => ({
    name: name.charAt(0).toUpperCase() + name.slice(1),
    endpoints,
  }));
}

/**
 * Generate cache key based on project path and endpoint signatures
 */
function generateCacheKey(projectPath: string, functionObjects: OpenAIFunctionObject[]): string {
  const endpointSignatures = functionObjects
    .map(f => `${f.name}:${f.description}`)
    .sort()
    .join('|');

  const hash = createHash('sha256')
    .update(projectPath + endpointSignatures)
    .digest('hex')
    .substring(0, 16);

  return `prompt-${hash}.txt`;
}

/**
 * Get cache file path
 */
function getCacheFilePath(projectPath: string, functionObjects: OpenAIFunctionObject[]): string {
  const cacheDir = path.join(process.cwd(), '.mastra', 'cache');
  const cacheKey = generateCacheKey(projectPath, functionObjects);
  return path.join(cacheDir, cacheKey);
}

/**
 * Enrich prompt using Groq API
 */
async function enrichPromptWithGroq(
  basePrompt: string,
  functionObjects: OpenAIFunctionObject[]
): Promise<string> {
  const groqApiKey = process.env.GROQ_API_KEY;

  if (!groqApiKey) {
    return basePrompt; // Return base prompt if no API key
  }

  const endpointSummary = functionObjects
    .map(f => `- ${f.name}: ${f.description}`)
    .join('\n');

  const enrichmentPrompt = `Analyze the following API endpoints and generate an enhanced system prompt for an AI assistant that will use these endpoints.

Endpoints:
${endpointSummary}

Current base prompt:
${basePrompt}

Generate an enhanced, more specific system prompt that:
1. Describes the purpose and domain of the API based on the endpoints
2. Provides clear guidance on when and how to use each category of endpoints
3. Includes best practices for interacting with this specific API
4. Maintains a helpful, conversational tone
5. Is more specific than the generic base prompt

Return only the enhanced prompt text, no additional commentary.`;

  try {
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${groqApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'llama-3.3-70b-versatile',
        messages: [
          {
            role: 'user',
            content: enrichmentPrompt,
          },
        ],
        temperature: 0.7,
        max_tokens: 2000,
      }),
    });

    if (!response.ok) {
      throw new Error(`Groq API error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    return data.choices[0]?.message?.content?.trim() || basePrompt;
  } catch (error) {
    console.warn(`[Discovery] Groq API enrichment failed: ${error instanceof Error ? error.message : String(error)}`);
    return basePrompt; // Fallback to base prompt
  }
}

/**
 * Generate hybrid system prompt (generic base + auto-generated endpoint details)
 * Optionally enriched with Groq API and cached to disk
 */
async function generateSystemPrompt(
  functionObjects: OpenAIFunctionObject[],
  projectPath: string,
  customInstructions?: string,
  onProgress?: (message: string) => void
): Promise<string> {
  if (customInstructions) {
    return customInstructions;
  }

  // Generic base template
  const base = `You are a helpful assistant that can interact with API endpoints to help users accomplish their tasks.

When responding:
- Always provide clear, concise information
- Use the appropriate tools to fetch data or perform actions
- If a request fails, explain what went wrong and suggest alternatives
- Be proactive in suggesting useful actions based on available capabilities
- Format responses in a natural, conversational way`;

  // Group endpoints by category
  const categories = groupEndpointsByCategory(functionObjects);

  if (categories.length === 0) {
    return base;
  }

  // Generate sections for each category
  const sections = categories.map(cat => {
    const endpointList = cat.endpoints
      .map(e => `  - ${e.name}: ${e.description}`)
      .join('\n');
    return `## ${cat.name} Operations\n${endpointList}`;
  });

  const basePrompt = `${base}

## Available Capabilities

${sections.join('\n\n')}

Use the tools above to fulfill user requests. Each tool corresponds to an API endpoint that you can call.`;

  // Check if Groq enrichment is enabled
  const useGroqEnrichment = process.env.USE_GROQ_ENRICHMENT !== 'false' && process.env.GROQ_API_KEY;

  if (!useGroqEnrichment) {
    return basePrompt;
  }

  // Check cache first
  const cacheFilePath = getCacheFilePath(projectPath, functionObjects);

  try {
    const cachedPrompt = await readFile(cacheFilePath, 'utf-8');
    onProgress?.('Using cached enriched prompt');
    return cachedPrompt;
  } catch {
    // Cache miss - proceed with enrichment
  }

  // Enrich with Groq API
  onProgress?.('Enriching prompt with Groq API...');
  const enrichedPrompt = await enrichPromptWithGroq(basePrompt, functionObjects);

  // Save to cache
  try {
    const cacheDir = path.dirname(cacheFilePath);
    await mkdir(cacheDir, { recursive: true });
    await writeFile(cacheFilePath, enrichedPrompt, 'utf-8');
    onProgress?.('Saved enriched prompt to cache');
  } catch (error) {
    onProgress?.(`Warning: Failed to cache prompt: ${error instanceof Error ? error.message : String(error)}`);
  }

  return enrichedPrompt;
}

/**
 * Generate a Mastra agent from a Next.js project
 */
export async function generateAgentFromProject(options: GenerateAgentOptions) {
  const {
    projectPath,
    baseUrl = process.env.API_BASE_URL || 'http://localhost:3000',
    agentName = process.env.AGENT_NAME || 'Discovered API Agent',
    agentInstructions = process.env.AGENT_INSTRUCTIONS,
    onProgress = (msg) => console.log(`[Discovery] ${msg}`),
  } = options;

  onProgress(`Scanning Next.js project: ${projectPath}`);

  // Step 1: Discover routes
  const apiPath = path.join(projectPath, 'app', 'api');

  try {
    await stat(apiPath);
  } catch {
    throw new Error(`API directory not found: ${apiPath}`);
  }

  const routes = await scanAppRouterRoutes(apiPath, projectPath);
  onProgress(`Found ${routes.length} API routes`);

  if (routes.length === 0) {
    throw new Error('No API routes found');
  }

  // Step 2: Extract TSDoc and convert to function objects
  onProgress(`Extracting TSDoc from ${routes.length} routes...`);
  const functionObjects: OpenAIFunctionObject[] = [];

  for (const route of routes) {
    try {
      const tsdoc = extractTSDocFromFile(route.path, route.method);
      if (tsdoc) {
        const funcObj = convertToOpenAIFunction(route.routePath, route.method, tsdoc);
        functionObjects.push(funcObj);
      }
    } catch (error) {
      onProgress(`Warning: Failed to extract from ${route.routePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  onProgress(`Generated ${functionObjects.length} function objects`);

  // Step 3: Create tools from function objects
  onProgress(`Creating ${functionObjects.length} tools...`);
  const tools: Record<string, any> = {};

  for (const funcObj of functionObjects) {
    try {
      const tool = createToolFromFunctionObject(funcObj, baseUrl);
      tools[funcObj.name] = tool;
    } catch (error) {
      onProgress(`Warning: Failed to create tool for ${funcObj.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  onProgress(`Created ${Object.keys(tools).length} tools`);

  // Step 4: Generate system prompt (with optional Groq enrichment and caching)
  const instructions = await generateSystemPrompt(functionObjects, projectPath, agentInstructions, onProgress);

  // Step 5: Configure voice (ElevenLabs)
  let voice: ElevenLabsVoice | undefined;
  if (process.env.ELEVENLABS_API_KEY) {
    onProgress('Configuring ElevenLabs voice...');
    voice = new ElevenLabsVoice({
      speechModel: {
        name: 'eleven_flash_v2',
        apiKey: process.env.ELEVENLABS_API_KEY,
      }
    });
  }

  // Step 6: Create agent
  onProgress(`Creating agent: ${agentName}...`);
  if (voice) {
    onProgress('ElevenLabs voice configured');
  }
  const agent = new Agent({
    name: agentName,
    instructions,
    model: 'groq/llama-3.1-8b-instant',
    tools,
    voice,
    memory: new Memory({
      storage: new LibSQLStore({
        url: 'file:../mastra.db',
      }),
    }),
  });

  onProgress(`✓ Agent ready: ${agentName}`);
  return agent;
}

