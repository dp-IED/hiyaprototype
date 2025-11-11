import { Mastra } from '@mastra/core/mastra';
import { PinoLogger } from '@mastra/loggers';
import { LibSQLStore } from '@mastra/libsql';
import { weatherWorkflow } from './workflows/weather-workflow';
import { toolCallAppropriatenessScorer, completenessScorer, translationScorer } from './scorers/weather-scorer';
import { generateAgentFromProject } from './utils/generate-agent-from-project';
import path from 'path';
import { triageWorkflow } from './utils/triage-call';

const DISCOVERY_PROJECT_PATH = process.env.DISCOVERY_PROJECT_PATH ||
  path.resolve(process.cwd(), '../hiyamanager');

let discoveredAgent: Awaited<ReturnType<typeof generateAgentFromProject>> | null = null;

const showProgress = (message: string) => {
  console.log(`[Discovery] ${message}`);
};

const discoveryPromise = (async () => {
  try {
    showProgress('Starting endpoint discovery...');
    discoveredAgent = await generateAgentFromProject({
      projectPath: DISCOVERY_PROJECT_PATH,
      baseUrl: process.env.API_BASE_URL || 'http://localhost:3000',
      agentName: process.env.AGENT_NAME || 'Discovered API Agent',
      agentInstructions: process.env.AGENT_INSTRUCTIONS,
      onProgress: showProgress,
    });
    showProgress('✓ Discovery complete');
    return discoveredAgent;
  } catch (error) {
    console.error('[Discovery] Failed to discover API agent:', error);
    showProgress('✗ Discovery failed - continuing without discovered agent');
    return null;
  }
})();

const discoveredAgentResult = await discoveryPromise;

const agents: Record<string, any> = {};
if (discoveredAgentResult) {
  agents.discoveredAgent = discoveredAgentResult;
  console.log('[Mastra] Discovered API agent registered');
}

export const mastra = new Mastra({
  workflows: { triageWorkflow },
  agents,
  scorers: { toolCallAppropriatenessScorer, completenessScorer, translationScorer },
  storage: new LibSQLStore({
    url: ":memory:",
  }),
  logger: new PinoLogger({
    name: 'Mastra',
    level: 'info',
  }),
  telemetry: {
    enabled: false,
  },
  observability: {
    default: { enabled: true },
  },
});

export { discoveryPromise };
