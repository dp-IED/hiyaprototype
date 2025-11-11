#!/usr/bin/env node

import { readdir, stat } from 'fs/promises';
import { join, resolve } from 'path';
import { readFile } from 'fs/promises';
import { extractTSDocFromFile, convertToOpenAIFunction, ExtractedTSDoc } from './tsdoc-extractor.js';
import { writeFile } from 'fs/promises';

interface RouteInfo {
  path: string;
  routePath: string;
  method: string;
  filePath: string;
}

interface ValidationResult {
  route: RouteInfo;
  success: boolean;
  tsdoc?: ExtractedTSDoc;
  functionObject?: any;
  errors: string[];
  warnings: string[];
}

/**
 * Simple argument parser
 */
function parseArgs(): { project: string; output: string } {
  const args = process.argv.slice(2);
  let project = resolve(process.cwd(), '../hiyamanager');
  let output = 'tsdoc-functions.json';

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--project' && args[i + 1]) {
      project = resolve(args[i + 1]);
      i++;
    } else if (args[i] === '--output' && args[i + 1]) {
      output = args[i + 1];
      i++;
    }
  }

  return { project, output };
}

/**
 * Scan for Next.js API routes (App Router)
 */
async function scanAppRouterRoutes(
  apiPath: string,
  projectPath: string
): Promise<RouteInfo[]> {
  const routes: RouteInfo[] = [];

  async function traverse(dir: string, routePrefix: string = ''): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);

      // Skip route groups: (groupName)
      if (entry.isDirectory() && entry.name.startsWith('(') && entry.name.endsWith(')')) {
        await traverse(fullPath, routePrefix);
        continue;
      }

      if (entry.isDirectory()) {
        // Handle dynamic segments
        let segment = entry.name;
        if (segment.startsWith('[') && segment.endsWith(']')) {
          const paramName = segment.slice(1, -1);
          if (paramName.startsWith('...')) {
            segment = `[...${paramName.slice(3)}]`;
          } else {
            segment = `[${paramName}]`;
          }
        }
        const newPrefix = routePrefix ? `${routePrefix}/${segment}` : `/${segment}`;
        await traverse(fullPath, newPrefix);
      } else if (entry.name === 'route.ts' || entry.name === 'route.tsx') {
        const routePath = `/api${routePrefix}`;
        const methods = await extractMethodsFromRouteFile(fullPath);

        for (const method of methods) {
          routes.push({
            path: fullPath,
            routePath,
            method,
            filePath: fullPath.replace(projectPath, '').replace(/^\//, ''),
          });
        }
      }
    }
  }

  await traverse(apiPath);
  return routes;
}

/**
 * Extract HTTP methods from a route file
 */
async function extractMethodsFromRouteFile(
  filePath: string
): Promise<Array<'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH'>> {
  const content = await readFile(filePath, 'utf-8');
  const methods: Array<'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH'> = [];

  const methodRegex = /export\s+(async\s+)?function\s+(GET|POST|PUT|DELETE|PATCH)/gi;
  const matches = content.matchAll(methodRegex);

  for (const match of matches) {
    const method = match[2].toUpperCase() as 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
    if (!methods.includes(method)) {
      methods.push(method);
    }
  }

  return methods.length > 0 ? methods : ['GET'];
}

/**
 * Validate extracted TSDoc
 */
function validateTSDoc(route: RouteInfo, tsdoc: ExtractedTSDoc): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];

  // Check for @route tag
  if (!tsdoc.route) {
    errors.push('Missing @route tag');
  }

  // Check for description
  if (!tsdoc.description) {
    warnings.push('Missing description');
  }

  // Check for @returns documentation
  if (!tsdoc.returns) {
    warnings.push('Missing @returns documentation');
  }

  // Check for parameters (if method is not GET, might have body params)
  if (route.method !== 'GET' && tsdoc.parameters.length === 0) {
    warnings.push('No @param tags found (might have request body parameters)');
  }

  // Validate parameter documentation
  for (const param of tsdoc.parameters) {
    if (!param.description) {
      warnings.push(`Parameter ${param.name} missing description`);
    }
    if (!param.type || param.type === 'any') {
      warnings.push(`Parameter ${param.name} has unclear type`);
    }
  }

  return { errors, warnings };
}

/**
 * Main execution
 */
async function main() {
  const { project, output } = parseArgs();

  console.log(`\n🔍 Scanning Next.js project: ${project}`);
  console.log(`📝 Output file: ${output}\n`);

  // Check if project exists
  try {
    await stat(project);
  } catch {
    console.error(`❌ Project path does not exist: ${project}`);
    process.exit(1);
  }

  // Scan for routes
  const appApiPath = join(project, 'app', 'api');
  let routes: RouteInfo[] = [];

  try {
    await stat(appApiPath);
    routes = await scanAppRouterRoutes(appApiPath, project);
    console.log(`✅ Found ${routes.length} API routes\n`);
  } catch {
    console.error(`❌ No app/api directory found in ${project}`);
    process.exit(1);
  }

  if (routes.length === 0) {
    console.warn('⚠️  No routes found');
    process.exit(0);
  }

  // Extract TSDoc from each route
  const results: ValidationResult[] = [];
  const functionObjects: any[] = [];

  for (const route of routes) {
    const result: ValidationResult = {
      route,
      success: false,
      errors: [],
      warnings: [],
    };

    try {
      // Extract TSDoc
      const tsdoc = extractTSDocFromFile(route.path, route.method);
      
      if (!tsdoc) {
        result.errors.push(`Could not find ${route.method} function`);
        results.push(result);
        continue;
      }

      result.tsdoc = tsdoc;

      // Validate
      const validation = validateTSDoc(route, tsdoc);
      result.errors.push(...validation.errors);
      result.warnings.push(...validation.warnings);

      // Convert to OpenAI function object
      const functionObj = convertToOpenAIFunction(route.routePath, route.method, tsdoc);
      result.functionObject = functionObj;
      functionObjects.push(functionObj);

      result.success = result.errors.length === 0;
    } catch (error) {
      result.errors.push(`Error: ${error instanceof Error ? error.message : String(error)}`);
    }

    results.push(result);
  }

  // Print results
  console.log('📊 Validation Results:\n');
  console.log('═'.repeat(80));

  let successCount = 0;
  let errorCount = 0;
  let warningCount = 0;

  for (const result of results) {
    const status = result.success ? '✅' : '❌';
    console.log(`${status} ${result.route.method} ${result.route.routePath}`);
    
    if (result.errors.length > 0) {
      errorCount += result.errors.length;
      result.errors.forEach(err => console.log(`   ❌ ${err}`));
    }
    
    if (result.warnings.length > 0) {
      warningCount += result.warnings.length;
      result.warnings.forEach(warn => console.log(`   ⚠️  ${warn}`));
    }

    if (result.success) {
      successCount++;
    }
  }

  console.log('\n' + '═'.repeat(80));
  console.log(`\n📈 Summary:`);
  console.log(`   Total routes: ${results.length}`);
  console.log(`   ✅ Successful: ${successCount}`);
  console.log(`   ❌ Errors: ${errorCount}`);
  console.log(`   ⚠️  Warnings: ${warningCount}`);

  // Save function objects to file
  try {
    await writeFile(output, JSON.stringify(functionObjects, null, 2));
    console.log(`\n💾 Saved ${functionObjects.length} function objects to ${output}`);
  } catch (error) {
    console.error(`\n❌ Failed to write output file: ${error}`);
    process.exit(1);
  }

  // Print sample function object
  if (functionObjects.length > 0) {
    console.log('\n📋 Sample function object:');
    console.log(JSON.stringify(functionObjects[0], null, 2));
  }

  // Exit with error code if there are critical errors
  if (errorCount > 0) {
    console.log('\n⚠️  Some routes have errors. Review the output above.');
    process.exit(1);
  }

  console.log('\n✅ Extraction completed successfully!\n');
}

// Run if executed directly
main().catch(error => {
  console.error('Fatal error:', error);
  process.exit(1);
});

