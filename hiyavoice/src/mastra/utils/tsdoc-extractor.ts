import { Project, SourceFile, FunctionDeclaration } from 'ts-morph';
import { TSDocParser, DocComment, DocParamBlock } from '@microsoft/tsdoc';

export interface ExtractedTSDoc {
  description: string;
  route?: string;
  parameters: ParameterInfo[];
  returns?: string;
  examples: string[];
  throws?: string;
}

export interface ParameterInfo {
  name: string;
  type: string;
  description?: string;
  required: boolean;
  path: string; // Full path like "body.type" or "request.url.searchParams.callId"
}

export interface OpenAIFunctionObject {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, {
      type: string;
      description?: string;
      enum?: string[];
    }>;
    required: string[];
  };
  // Add examples as metadata (not part of OpenAI standard but useful)
  examples?: string[];
}

/**
 * Extract TSDoc from a TypeScript file for a specific function
 */
export function extractTSDocFromFile(
  filePath: string,
  functionName: string
): ExtractedTSDoc | null {
  const project = new Project({
    skipAddingFilesFromTsConfig: true,
  });

  const sourceFile = project.addSourceFileAtPath(filePath);
  const functionDecl = sourceFile.getFunction(functionName);

  if (!functionDecl) {
    return null;
  }

  return extractTSDocFromFunction(functionDecl, sourceFile);
}

/**
 * Extract TSDoc from a function declaration using @microsoft/tsdoc
 */
export function extractTSDocFromFunction(
  functionDecl: FunctionDeclaration,
  sourceFile: SourceFile
): ExtractedTSDoc {
  const result: ExtractedTSDoc = {
    description: '',
    parameters: [],
    examples: [],
  };

  // Try to get JSDoc attached to function first
  let jsdocs = functionDecl.getJsDocs();

  // If no attached JSDoc, look for leading comment blocks
  let commentText: string | null = null;
  if (jsdocs.length === 0) {
    const leadingComments = functionDecl.getLeadingCommentRanges();
    for (const commentRange of leadingComments) {
      const text = commentRange.getText();
      if (text.trim().startsWith('/**')) {
        commentText = text;
        break;
      }
    }
  } else {
    // Get comment text from attached JSDoc
    const jsdoc = jsdocs[0];
    const start = jsdoc.getStart();
    const end = jsdoc.getEnd();
    commentText = sourceFile.getFullText().substring(start, end);
  }

  if (!commentText) {
    return result;
  }

  const tsdocParser = new TSDocParser();
  const parserContext = tsdocParser.parseString(commentText);
  const docComment: DocComment = parserContext.docComment;

  // Extract @route from raw comment text (TSDoc does not parse this)
  const routeMatch = commentText.match(/@route\s+([^\n\*]+)/);
  if (routeMatch) {
    result.route = routeMatch[1].trim();
  }

  for (const block of docComment.customBlocks) {
    if (block.blockTag.tagName === '@route') {
      result.route = extractTextFromNode(block).trim();
      break;
    }
  }

  if (docComment.summarySection) {
    for (const node of docComment.summarySection.nodes) {
      if (node.kind === 'InlineTag' && (node as any).tagName === '@route') {
        const routeContent = extractTextFromNode((node as any).tagContent);
        if (routeContent && !result.route) {
          result.route = routeContent.trim();
        }
      }
    }
  }

  // Extract description - get text from summary section nodes, excluding @route
  if (docComment.summarySection) {
    const summaryText: string[] = [];
    for (const node of docComment.summarySection.nodes) {
      // already extracted @route
      if (node.kind === 'InlineTag' && (node as any).tagName === '@route') {
        continue;
      }
      if (node.kind === 'PlainText' || node.kind === 'CodeSpan') {
        summaryText.push((node as any).text || '');
      } else {
        summaryText.push(extractTextFromNode(node));
      }
    }
    let desc = summaryText.join('').trim();
    // Remove any remaining @route references from description
    desc = desc.replace(/@route\s+[^\s]+/g, '').trim();
    // Remove route path if it appears at the end (e.g., "description. POST /api/route")
    if (result.route) {
      desc = desc.replace(new RegExp(`\\s*${result.route.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`), '').trim();
    }
    result.description = desc;
  }

  // Extract @param blocks
  const allParams: ParameterInfo[] = [];
  for (const paramBlock of docComment.params.blocks) {
    // Debug: check if parameter name contains dots
    const paramName = paramBlock.parameterName || '';
    const param = extractParameterFromTSDocBlock(paramBlock, commentText);
    if (param) {
      allParams.push(param);
    }
  }

  // Try to extract from raw comment text for nested parameters that TSDoc might not parse correctly
  const lines = commentText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/^\s*\*\s?/, '').trim();
    // Match @param {type} [path.nested] or path.nested - description
    // Default values: [param=value]
    const paramMatch = line.match(/@param\s+\{([^}]+)\}\s+(\[)?([\w.]+)(?:=[^\]]+)?(\])?\s*-\s*(.+)/);
    if (paramMatch) {
      const [, type, openBracket, path, closeBracket, description] = paramMatch;
      const cleanPath = path.replace(/[\[\]]/g, '');
      const hasBrackets = !!openBracket || !!closeBracket;

      if (cleanPath.includes('.')) {
        // nested parameter
        const pathParts = cleanPath.split('.');
        const name = pathParts[pathParts.length - 1];
        // already have this parameter
        if (!allParams.find(p => p.path === cleanPath || p.path === path)) {
          // union types in description
          let finalType = type.trim();
          const unionMatch = description.match(/either\s+['"]([^'"]+)['"]\s+or\s+['"]([^'"]+)['"]/i);
          if (unionMatch) {
            finalType = `'${unionMatch[1]}' | '${unionMatch[2]}'`;
          }

          // optional (has brackets or mentions optional/default)
          const isOptional = hasBrackets ||
            description.toLowerCase().includes('optional') ||
            description.toLowerCase().includes('default');

          allParams.push({
            name,
            type: finalType,
            description: description.trim(),
            required: !isOptional,
            path: cleanPath,
          });
        }
      }
    }
  }

  // Filter out parent parameters if we have nested ones
  const nestedPaths = new Set(allParams.map(p => p.path));
  result.parameters = allParams.filter(param => {
    // parent path and we have nested paths, skip it
    if (param.path.includes('.')) {
      return true;
    }
    const hasNested = Array.from(nestedPaths).some(path =>
      path.startsWith(param.path + '.')
    );
    return !hasNested; // Skip parent if it has nested children
  });

  // Extract @returns
  if (docComment.returnsBlock) {
    result.returns = extractTextFromNode(docComment.returnsBlock.content).trim();
  }

  // Extract custom blocks (@route, @throws, @example)
  for (const block of docComment.customBlocks) {
    const blockName = block.blockTag.tagName;
    const content = extractTextFromNode(block);

    switch (blockName) {
      case '@route':
        result.route = content.trim();
        break;
      case '@throws':
        result.throws = content.trim();
        break;
      case '@example':
        const formattedExample = content
          .trim()
          .replace(/\n\s*\n/g, '\n')
          .replace(/^\/\/\s*/gm, '')
          .trim();
        result.examples.push(formattedExample);
        break;
    }
  }

  // try to extract @returns from raw text if not found
  if (!result.returns) {
    const returnsMatch = commentText.match(/@returns\s+\{([^}]+)\}\s*(.+?)(?=\n\s*\*\/|\n\s*@|\n\s*\*$)/s);
    if (returnsMatch) {
      result.returns = `${returnsMatch[1].trim()} - ${returnsMatch[2].trim()}`;
    }
  }

  return result;
}

/**
 * Recursively extract text from a TSDoc node
 */
function extractTextFromNode(node: any): string {
  if (typeof node === 'string') {
    return node;
  }

  if (!node) {
    return '';
  }

  // Handle different node types
  if (node.text !== undefined) {
    return node.text;
  }

  if (node.nodes && Array.isArray(node.nodes)) {
    return node.nodes.map((n: any) => extractTextFromNode(n)).join('');
  }

  if (node.content && node.content.nodes) {
    return node.content.nodes.map((n: any) => extractTextFromNode(n)).join('');
  }

  // Try to get text from children
  if (node.getChildNodes) {
    const children = node.getChildNodes();
    return children.map((n: any) => extractTextFromNode(n)).join('');
  }

  return '';
}

/**
 * Extract parameter information from a TSDoc @param block
 */
function extractParameterFromTSDocBlock(paramBlock: DocParamBlock, commentText: string): ParameterInfo | null {
  const parameterName = paramBlock.parameterName;
  if (!parameterName) {
    return null;
  }

  // Get the type from the parameter name (e.g., "body.type" -> extract "type")
  const pathParts = parameterName.split('.');
  const name = pathParts[pathParts.length - 1];

  // Extract content from the param block
  const content = extractTextFromNode(paramBlock.content);

  // Parse format: {Type} description
  // Examples:
  // - {Object} body - The request body
  // - {string} body.type - The type of agent to create. Must be either 'AI' or 'HUMAN'
  // - {string} callId - The ID of the call to retrieve (required query parameter)
  let type = 'any';
  let description = content.trim();

  // Try to extract type from content - handle both formats:
  // 1. {Type} description
  // 2. Just description (type might be in the TSDoc parameter type annotation)
  const typeMatch = content.match(/^\s*\{([^}]+)\}\s*(.*)/);
  if (typeMatch) {
    type = typeMatch[1].trim();
    description = typeMatch[2].trim();
  } else {
    // If no type in content, check if TSDoc has a type annotation
    // TSDoc might store type separately
    if ((paramBlock as any).typeExpression) {
      const typeExpr = (paramBlock as any).typeExpression;
      if (typeExpr) {
        type = extractTextFromNode(typeExpr).trim();
      }
    }

    // If still no type, try to infer from description
    if (type === 'any') {
      const typeHintMatch = description.match(/\b(string|number|boolean|Object|Array|Promise)\b/i);
      if (typeHintMatch) {
        type = typeHintMatch[1];
      }
    }
  }

  // Also check raw comment text for the type if still not found
  if (type === 'any' && parameterName) {
    // Look for @param {type} parameterName pattern in raw text
    // Handle both simple params and nested params, with optional brackets
    const escapedName = parameterName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rawParamMatch = commentText.match(new RegExp(`@param\\s+\\{([^}]+)\\}\\s+(?:\\[)?${escapedName}(?:=[^\\]]+)?(?:\\])?\\s*-\\s*(.+?)(?=\\n\\s*\\*\\/|\\n\\s*@|\\n\\s*\\*$|\\n\\s*\\*\\s*@)`, 's'));
    if (rawParamMatch) {
      type = rawParamMatch[1].trim();
      if (!description && rawParamMatch[2]) {
        description = rawParamMatch[2].trim();
      }
    }
  }

  // If type is still 'any' for a simple parameter name (no dots), try a simpler match
  if (type === 'any' && !parameterName.includes('.')) {
    const simpleMatch = commentText.match(new RegExp(`@param\\s+\\{([^}]+)\\}\\s+${parameterName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*-\\s*(.+?)(?=\\n|\\*\\/)`, 's'));
    if (simpleMatch) {
      type = simpleMatch[1].trim();
      if (!description && simpleMatch[2]) {
        description = simpleMatch[2].trim();
      }
    }
  }

  // Check for union types in description (e.g., "Must be either 'AI' or 'HUMAN'")
  const unionMatch = description.match(/either\s+['"]([^'"]+)['"]\s+or\s+['"]([^'"]+)['"]/i);
  if (unionMatch) {
    type = `'${unionMatch[1]}' | '${unionMatch[2]}'`;
  }

  // Determine if required
  const isOptional = parameterName.includes('[') ||
    description.toLowerCase().includes('optional') ||
    description.toLowerCase().includes('default');
  const required = !isOptional;

  return {
    name,
    type,
    description: description || undefined,
    required,
    path: parameterName,
  };
}

/**
 * Convert TypeScript type string to JSON Schema type
 */
function mapTypeToJSONSchema(type: string): { type: string; enum?: string[] } {
  // Handle union types like 'AI' | 'HUMAN'
  if (type.includes('|')) {
    const enumValues = type
      .split('|')
      .map(t => t.trim().replace(/['"]/g, ''))
      .filter(Boolean);
    if (enumValues.length > 0) {
      return { type: 'string', enum: enumValues };
    }
  }

  // Handle primitive types
  const lowerType = type.toLowerCase();
  if (lowerType === 'string' || lowerType.includes('string')) {
    return { type: 'string' };
  }
  if (lowerType === 'number' || lowerType.includes('number')) {
    return { type: 'number' };
  }
  if (lowerType === 'boolean' || lowerType.includes('boolean')) {
    return { type: 'boolean' };
  }
  if (lowerType.includes('array') || lowerType.endsWith('[]')) {
    return { type: 'array' };
  }

  // Default to object for complex types
  return { type: 'object' };
}

/**
 * Convert extracted TSDoc to OpenAI function object format
 */
export function convertToOpenAIFunction(
  routePath: string,
  httpMethod: string,
  tsdoc: ExtractedTSDoc
): OpenAIFunctionObject {
  // Generate function name from route path
  const functionName = routePath
    .replace(/^\/api\//, '')
    .replace(/\//g, '_')
    .replace(/\[([^\]]+)\]/g, '$1') // Convert [id] to id
    .replace(/\.\.\./g, '') // Remove ... from catch-all
    .replace(/[^a-z0-9_]/gi, '')
    .toLowerCase() + `_${httpMethod.toLowerCase()}`;

  // Build parameters schema
  const properties: Record<string, { type: string; description?: string; enum?: string[] }> = {};
  const required: string[] = [];

  for (const param of tsdoc.parameters) {
    // Extract the actual parameter name (not the full path)
    const paramName = param.name;
    const schemaType = mapTypeToJSONSchema(param.type);

    properties[paramName] = {
      type: schemaType.type,
      description: param.description,
      ...(schemaType.enum && { enum: schemaType.enum }),
    };

    if (param.required) {
      required.push(paramName);
    }
  }

  const functionObj: OpenAIFunctionObject = {
    name: functionName,
    description: tsdoc.description || `${httpMethod} ${routePath}`,
    parameters: {
      type: 'object',
      properties,
      required,
    },
  };

  // Add examples if available
  if (tsdoc.examples.length > 0) {
    functionObj.examples = tsdoc.examples;
  }

  return functionObj;
}
