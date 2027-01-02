import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import {
  BASE_RULES,
  createGrammarTools,
  createVerdictTool,
  isRuntimeHardStop,
  redactStepText,
  VERDICT_RULES,
  type ExecutorModelCall,
  type StepExecutor,
  type VerdictTool,
} from "@e2e-dev/core/agent";
import * as z from "zod";

const SERVER = "page";
const MODEL = "sonnet";
// The grammar also builds screenshot, tap_at and type_at, which the page engine cannot serve.
const OFFERED = new Set(["observe", "tap", "type", "type_secret", "press", "select", "check"]);
const SYSTEM = `This conversation drives a real web page, one step: an action to perform, with the current screen.
Use only the tools of this conversation. You have no access to files, a shell, or the network.
The step ends when you call complete_step.

${BASE_RULES}

${VERDICT_RULES}`;

type StepTool = VerdictTool["tool"] | ReturnType<typeof createGrammarTools>[string];

const textOf = (output: unknown) =>
  typeof output === "string"
    ? output
    : typeof output === "object" &&
        output !== null &&
        "text" in output &&
        typeof output.text === "string"
      ? output.text
      : "";

/**
 * An e2e step executor on the user's own Claude Code: `query()` spawns their binary and serves the
 * step tools from an in-process MCP server. Secret values never reach it; e2e hands over names.
 */
export const claudeSdkExecutor = (options: {
  readonly executablePath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly managedMcpConfig: boolean;
  readonly cwd: string;
}): StepExecutor => ({
  name: "t3-claude-sdk",
  version: "1",
  cache: "inherit",
  async runStep(ctx) {
    const verdict = createVerdictTool(ctx.step.kind);
    const abort = new AbortController();
    let halted: unknown;
    const stopped = () => verdict.concluded() || halted !== undefined;
    const grammar = createGrammarTools(ctx, {
      guard: (body) => (stopped() ? Promise.resolve("The step has ended.") : body()),
    });
    const execute = async (definition: StepTool, name: string, args: unknown) =>
      redactStepText(
        ctx,
        textOf(await definition.execute?.(args, { toolCallId: name, messages: [], context: {} })),
      );
    const serve = (name: string, definition: StepTool) =>
      tool(
        name,
        typeof definition.description === "string" ? definition.description : name,
        definition.inputSchema instanceof z.ZodObject ? definition.inputSchema.shape : {},
        async (args) => {
          try {
            return { content: [{ type: "text", text: await execute(definition, name, args) }] };
          } catch (cause) {
            if (isRuntimeHardStop(cause)) {
              halted = cause;
              abort.abort();
              return {
                content: [{ type: "text", text: `The step has ended (${cause.code}).` }],
                isError: true,
              };
            }
            const said = redactStepText(
              ctx,
              (cause instanceof Error ? cause.message : String(cause)).split("\n")[0] ?? "",
            );
            return { content: [{ type: "text", text: `${name} failed: ${said}` }], isError: true };
          }
        },
      );
    const tools = [
      ...Object.entries(grammar)
        .filter(([name]) => OFFERED.has(name))
        .map(([name, definition]) => serve(name, definition)),
      serve("complete_step", verdict.tool),
    ];
    const observe = grammar.observe;
    const opening = observe === undefined ? "" : await execute(observe, "observe", {});
    const prompt = redactStepText(
      ctx,
      [
        `Step: ${ctx.step.instruction}`,
        ...(ctx.step.secrets.length === 0
          ? []
          : [
              `Secrets to fill with type_secret, by name: ${ctx.step.secrets
                .map((secret) => `${secret.name} (${secret.purpose})`)
                .join(", ")}`,
            ]),
        opening,
      ].join("\n\n"),
    );
    ctx.signal.throwIfAborted();
    const onAbort = () => abort.abort();
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    let usage: ExecutorModelCall | undefined;
    let failed = false;
    const conversation = query({
      prompt,
      options: {
        model: MODEL,
        pathToClaudeCodeExecutable: options.executablePath,
        env: {
          ...options.environment,
          ENABLE_CLAUDEAI_MCP_SERVERS: "false",
          CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
        },
        cwd: options.cwd,
        abortController: abort,
        systemPrompt: SYSTEM,
        tools: [],
        mcpServers: { [SERVER]: createSdkMcpServer({ name: SERVER, tools, alwaysLoad: true }) },
        allowedTools: tools.map((entry) => `mcp__${SERVER}__${entry.name}`),
        permissionMode: "dontAsk",
        settingSources: [],
        settings: { disableAllHooks: true },
        // managed-mcp.json already excludes filesystem MCP servers and forbids the flag.
        ...(options.managedMcpConfig ? {} : { strictMcpConfig: true }),
        persistSession: false,
        maxTurns: 24,
        stderr: () => undefined,
      },
    });
    try {
      for await (const message of conversation) {
        if (message.type !== "result") continue;
        usage = {
          inputTokens: message.usage.input_tokens,
          outputTokens: message.usage.output_tokens,
          cacheReadTokens: message.usage.cache_read_input_tokens,
          cacheWriteTokens: message.usage.cache_creation_input_tokens,
          estimatedCostUsd: message.total_cost_usd,
          durationMs: message.duration_ms,
          modelId: MODEL,
          provider: "claude-code",
        };
      }
    } catch {
      failed = !stopped() && !ctx.signal.aborted;
    } finally {
      ctx.signal.removeEventListener("abort", onAbort);
      conversation.close();
    }
    if (!ctx.signal.aborted) ctx.budgets.recordModelCall(usage);
    if (halted !== undefined) throw halted;
    ctx.signal.throwIfAborted();
    // Fixed reasons only: the model's prose and the CLI's stderr never leave this function.
    if (failed)
      return {
        status: "blocked",
        errorCode: "MODEL_PROVIDER_FAILED",
        summary: "The Claude process failed.",
      };
    return (
      verdict.verdict() ?? {
        status: "failed",
        errorCode: "STEP_NO_CONCLUSION",
        summary: "The model ended its turn without complete_step.",
      }
    );
  },
});
