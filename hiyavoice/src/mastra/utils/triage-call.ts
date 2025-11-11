import { createStep, createWorkflow } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from "@mastra/memory";
import { z } from 'zod';

const inSchema = z.object({
  message: z.string(),
})

const outSchema = z.enum(['API Issue', 'Billing / Subscription Management', 'Login Issues', 'General Customer Complaint', 'Other'])

const instructions = "You are a helpful assistant in a call center. Your role is to triage customer requests in the following categories: ['API Issue', 'Billing / Subscription Management', 'Login Issues', 'General Customer Complaint', 'Other']. Output only one category. If no match is found, return 'Other'.";

const agent = new Agent({
  name: 'TriageAgent',
  instructions,
  model: 'groq/llama-3.3-70b-versatile',
  memory: new Memory({
    storage: new LibSQLStore({
      url: 'file:../mastra.db',
    }),
  }),
});

const triageStep = createStep({
  id: 'triage-step',
  inputSchema: inSchema,
  outputSchema: outSchema,
  execute: async ({ inputData, mastra }) => {
    const userInput = inputData;

    if (!userInput) {
      throw new Error('No Input provided')
    }

    const response = await agent.generate(
      [
        {
          'role': 'system',
          'content': instructions,
        },
        {
          'role': 'user',
          'content': inputData.message
        }],
      {
        structuredOutput: { schema: outSchema },
        memory: {
          thread: inputData.message,
          resource: inputData.message,
        },
      }
    );

    return response.object
  }
})


export const triageWorkflow = createWorkflow(
  {
    id: 'triage-workflow',
    inputSchema: inSchema,
    outputSchema: outSchema
  }
).then(triageStep)
  .commit()
