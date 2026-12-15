import { compileToolSchema } from './validateToolArgs.js';
import { checkToolPermission } from './permissions.js';
import { executeTool } from './executeTool.js';
import { SIDE_EFFECT_LEVELS } from '../agents/confirmationPolicy.js';
import { calculatorTool } from './calculator.js';
import { weatherTool } from './weather.js';
import { wikipediaTool } from './wikipedia.js';
import { githubTool } from './github.js';
import { currencyTool } from './currency.js';
import { webSearchTool } from './webSearch.js';
import { retrieveDocumentsTool } from './retrieve.js';
import { LOCAL_UTILITY_TOOLS } from './localUtilities.js';

/**
 * Phase 4.1: Centralized, Provider-Independent Tool Registry
 *
 * Single source of truth for tool definitions, JSON Schemas, timeouts,
 * permission scopes, provider-specific schema conversions, and safe execution.
 */

const TOOL_NAME_REGEX = /^[a-z][a-z0-9_]{1,63}$/;

export { SIDE_EFFECT_LEVELS };

const VALID_SIDE_EFFECT_LEVELS = new Set(Object.values(SIDE_EFFECT_LEVELS));

export function createToolRegistry(initialTools = []) {
  const tools = new Map();

  function register(tool) {
    if (!tool || typeof tool !== 'object') {
      throw new Error('Tool definition must be an object.');
    }
    const name = typeof tool.name === 'string' ? tool.name.trim() : '';
    if (!TOOL_NAME_REGEX.test(name)) {
      throw new Error(`Invalid tool name "${name}". Use lowercase alphanumeric and underscores.`);
    }
    if (tools.has(name)) {
      throw new Error(`Duplicate tool name "${name}" is already registered.`);
    }
    if (typeof tool.description !== 'string' || !tool.description.trim()) {
      throw new Error(`Tool "${name}" must define a non-empty description.`);
    }
    if (typeof tool.execute !== 'function') {
      throw new Error(`Tool "${name}" must define an execute(args, context) function.`);
    }
    if (typeof tool.permissionScope !== 'string' || !tool.permissionScope.trim()) {
      throw new Error(`Tool "${name}" must define a non-empty permissionScope.`);
    }
    if (typeof tool.timeout !== 'number' || !Number.isFinite(tool.timeout) || tool.timeout <= 0) {
      throw new Error(`Tool "${name}" must define a positive numeric timeout in milliseconds.`);
    }

    // Validate & compile JSON Schema eagerly at registration time.
    compileToolSchema(tool.inputSchema);

    const rawLevel = tool.sideEffectLevel;
    let sideEffectLevel;
    if (rawLevel === undefined || rawLevel === null) {
      sideEffectLevel =
        tool.category === 'utility' || tool.category === 'math'
          ? SIDE_EFFECT_LEVELS.LOCAL
          : SIDE_EFFECT_LEVELS.READ_ONLY;
    } else if (typeof rawLevel === 'string' && VALID_SIDE_EFFECT_LEVELS.has(rawLevel.trim().toLowerCase())) {
      sideEffectLevel = rawLevel.trim().toLowerCase();
    } else {
      throw new Error(
        `Tool "${name}" has invalid sideEffectLevel "${String(rawLevel)}". Allowed: read_only, local, side_effecting.`
      );
    }

    const requiresConfirmation = Boolean(
      sideEffectLevel === SIDE_EFFECT_LEVELS.SIDE_EFFECTING || tool.requiresConfirmation === true
    );
    const confirmationDescription =
      typeof tool.confirmationDescription === 'string' && tool.confirmationDescription.trim()
        ? tool.confirmationDescription.trim().slice(0, 300)
        : requiresConfirmation
          ? `Confirm execution of side-effecting tool "${name}".`
          : null;

    const frozenTool = Object.freeze({
      name,
      description: tool.description.trim(),
      category: typeof tool.category === 'string' ? tool.category : 'general',
      requiresAuth: Boolean(tool.requiresAuth || requiresConfirmation),
      permissionScope: tool.permissionScope.trim(),
      timeout: Math.floor(tool.timeout),
      sideEffectLevel,
      requiresConfirmation,
      confirmationDescription,
      inputSchema: tool.inputSchema,
      execute: tool.execute
    });

    tools.set(name, frozenTool);
    return frozenTool;
  }

  for (const t of initialTools) {
    register(t);
  }

  const registry = {
    register,

    get(name) {
      if (typeof name !== 'string') return null;
      return tools.get(name.trim()) || null;
    },

    has(name) {
      if (typeof name !== 'string') return false;
      return tools.has(name.trim());
    },

    list() {
      return Array.from(tools.values());
    },

    listNames() {
      return Array.from(tools.keys());
    },

    /**
     * Lists only the tools authorized for the given server-side execution context.
     */
    listForContext(context = {}) {
      return Array.from(tools.values()).filter((tool) => checkToolPermission(tool, context).allowed);
    },

    /**
     * Returns provider-neutral tool metadata & JSON Schemas (never exposes `execute`).
     */
    getToolDefinitions(context = null) {
      const source = context ? this.listForContext(context) : this.list();
      return source.map((t) => ({
        name: t.name,
        description: t.description,
        category: t.category,
        requiresAuth: t.requiresAuth,
        permissionScope: t.permissionScope,
        timeout: t.timeout,
        sideEffectLevel: t.sideEffectLevel,
        requiresConfirmation: t.requiresConfirmation,
        confirmationDescription: t.confirmationDescription,
        inputSchema: t.inputSchema
      }));
    },

    /**
     * Converts registered tools to OpenAI / Groq / OpenRouter Chat Completions `tools` format.
     */
    toOpenAITools(context = null) {
      return this.getToolDefinitions(context).map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema
        }
      }));
    },

    /**
     * Converts registered tools to Google Gemini `functionDeclarations` format.
     */
    toGeminiToolDeclarations(context = null) {
      const declarations = this.getToolDefinitions(context).map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.inputSchema
      }));
      return declarations.length > 0 ? [{ functionDeclarations: declarations }] : [];
    },

    /**
     * Executes a tool by name with full permission, validation, timeout, and error wrapping.
     */
    execute(toolName, args = {}, context = {}) {
      return executeTool({ registry, toolName, args, context });
    }
  };

  return registry;
}

export const DEFAULT_REAL_TOOLS = Object.freeze([
  calculatorTool,
  weatherTool,
  wikipediaTool,
  githubTool,
  currencyTool,
  webSearchTool,
  retrieveDocumentsTool,
  ...LOCAL_UTILITY_TOOLS
]);

export const toolRegistry = createToolRegistry(DEFAULT_REAL_TOOLS);

export default toolRegistry;
