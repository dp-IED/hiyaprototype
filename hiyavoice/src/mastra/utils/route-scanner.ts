import { readdir, readFile } from 'fs/promises';
import { join, relative } from 'path';

export interface RouteInfo {
  path: string;
  routePath: string;
  method: string;
  filePath: string;
}

/**
 * Scan App Router routes
 */
export async function scanAppRouterRoutes(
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
            filePath: relative(projectPath, fullPath),
          });
        }
      }
    }
  }

  await traverse(apiPath);
  return routes;
}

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

