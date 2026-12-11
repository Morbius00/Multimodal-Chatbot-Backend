import type { FunctionDeclaration } from '@google/genai';
import type { Tool } from '../types';
import { calculatorTool } from './calculator';
import { datetimeTool } from './datetime';
import { nearbyTool } from './nearby';
import { searchDocumentsTool } from './documents';
import { readWebpageTool } from './web-page';
import { webSearchTool } from './web-search';

export const ALL_TOOLS: Tool[] = [
  webSearchTool,
  readWebpageTool,
  searchDocumentsTool,
  calculatorTool,
  datetimeTool,
  nearbyTool,
];

export class ToolRegistry {
  private readonly byName: Map<string, Tool>;

  constructor(tools: Tool[] = ALL_TOOLS) {
    this.byName = new Map(tools.map((t) => [t.name, t]));
  }

  get(name: string): Tool | undefined {
    return this.byName.get(name);
  }

  declarations(): FunctionDeclaration[] {
    return [...this.byName.values()].map((t) => ({
      name: t.name,
      description: t.description,
      parametersJsonSchema: t.parameters,
    }));
  }
}
