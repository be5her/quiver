import type { z } from 'zod';
import { maskArguments, type AgentCallDecision, type ApprovalDetails, type ApprovalSubject } from './approvals';
import { canonicalJson } from './auto-run';
import { QuiverError } from './errors';
import { decideAgentPermission, workspaceRulesFor } from './permissions';
import { scrubDeep, scrubText } from './redact';
import type { AnyZodObject, CommandActionsInfo, CommandContext, CommandDefinition, CommandMeta, ModuleMain } from './types';

/** Filled in by `execute` for an `mcp` call: how the call got past the permissions, or why it did not. */
export interface ExecuteTrace {
  decision?: AgentCallDecision;
  /** What the call does, for a command that declares actions; absent when it declares none or `of` failed. */
  action?: string;
}

/** The commands whose `actions.of` threw already, so the error is logged once per command. */
const actionErrorsLogged = new Set<string>();

/**
 * The action of one call to a command that declares actions, or undefined: for a command without actions, and when
 * `of` throws (logged once per command), in which case only the rules for the whole command apply and the call counts
 * as one that changes data.
 */
export async function actionOf(command: CommandDefinition, input: unknown, ctx: CommandContext): Promise<string | undefined> {
  if (!command.actions) return undefined;
  try {
    const action = await command.actions.of(input as never, ctx);
    return typeof action === 'string' && action ? action : undefined;
  } catch (err) {
    if (!actionErrorsLogged.has(command.id)) {
      actionErrorsLogged.add(command.id);
      console.warn(`[quiver] could not tell the action of a ${command.id} call; its command-level agent rules apply: ${(err as Error)?.message ?? err}`);
    }
    return undefined;
  }
}

interface Registered {
  module: string;
  command: CommandDefinition;
}

export class CommandRegistry {
  private readonly commands = new Map<string, Registered>();
  private readonly modules = new Map<string, ModuleMain>();
  /** What `list` says about each command, worked out once: a command does not change after it is registered. */
  private readonly metas = new Map<string, CommandMeta>();

  register(moduleId: string, command: CommandDefinition): void {
    if (this.commands.has(command.id)) {
      throw new Error(`Command "${command.id}" is registered twice`);
    }
    this.commands.set(command.id, { module: moduleId, command });
  }

  registerModule(mod: ModuleMain): void {
    this.modules.set(mod.id, mod);
    for (const cmd of mod.commands) this.register(mod.id, cmd);
  }

  listModules(): ModuleMain[] {
    return [...this.modules.values()];
  }

  has(id: string): boolean {
    return this.commands.has(id);
  }

  get(id: string): Registered | undefined {
    return this.commands.get(id);
  }

  list(): CommandMeta[] {
    return [...this.commands.values()].map((entry) => ({ ...this.metaOf(entry) }));
  }

  private metaOf({ module, command }: Registered): CommandMeta {
    let meta = this.metas.get(command.id);
    if (!meta) {
      meta = {
        id: command.id,
        module,
        title: command.title,
        description: command.description,
        scope: command.scope,
        mutating: Boolean(command.mutating),
        conditional: typeof command.mutating === 'function',
        hidden: Boolean(command.hidden),
        noInput: command.input.safeParse({}).success,
      };
      this.metas.set(command.id, meta);
    }
    return meta;
  }

  /** The commands that declare actions, for agent rules (`db.query.run#ddl`). Hidden commands are left out. */
  listActions(): CommandActionsInfo[] {
    return [...this.commands.values()]
      .filter(({ command }) => command.actions && !command.hidden)
      .map(({ command }) => ({ commandId: command.id, actions: [...command.actions!.list], describe: { ...(command.actions!.describe ?? {}) } }));
  }

  async execute<O = unknown>(id: string, rawInput: unknown, ctx: CommandContext, trace: ExecuteTrace = {}): Promise<O> {
    const entry = this.commands.get(id);
    if (!entry) throw new QuiverError('UNKNOWN_COMMAND', `Unknown command "${id}"`);
    const { command } = entry;
    // Hidden commands are the window's own (pickers, settings, approvals): never a tool, also when an agent names one.
    if (ctx.caller === 'mcp' && command.hidden) {
      trace.decision = 'refused';
      throw new QuiverError('INVALID_INPUT', `Command "${id}" is only available in the Quiver window, not to agents`, { reason: 'hidden' });
    }

    if (command.scope === 'workspace' && !ctx.workspace) {
      throw new QuiverError('NO_WORKSPACE', `Command "${id}" needs an open workspace`);
    }
    const parsed = command.input.safeParse(rawInput ?? {});
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ');
      throw new QuiverError('INVALID_INPUT', `Invalid input for "${id}": ${issues}`, parsed.error.issues);
    }

    // Agents only: the UI is the user, and the CLI is the user's own process.
    if (ctx.caller !== 'mcp') return (await command.handler(parsed.data, ctx)) as O;
    const mutatingAuthorized = await this.authorize(command, parsed.data, ctx, trace);
    const callCtx: CommandContext = { ...ctx, mutatingAuthorized };
    let result: unknown;
    try {
      result = await command.handler(parsed.data, callCtx);
    } catch (err) {
      // A scrubber that fails itself never lets the error through as it was: the default scrub still applies.
      let scrubbed: unknown = err;
      if (command.scrubError) {
        try {
          scrubbed = await command.scrubError(err, parsed.data, callCtx);
        } catch {
          scrubbed = err;
        }
      }
      throw scrubAgentError(scrubbed);
    }
    // Secrets are masked for agents: what the command returns of a saved definition, by its own redactor.
    if (!command.redact) return result as O;
    try {
      return (await command.redact(result, parsed.data, callCtx)) as O;
    } catch {
      // Fails closed: a result its redactor could not mask is never handed over, nor what the redactor's error quotes.
      throw new QuiverError('INTERNAL', `The result of ${id} could not be masked for an agent, so it is not returned`);
    }
  }

  /**
   * Lets an agent's call through, asks the user about it, or refuses it, as the permissions say. Resolves to whether
   * the call counted as one that changes data.
   */
  private async authorize(command: CommandDefinition, input: unknown, ctx: CommandContext, trace: ExecuteTrace): Promise<boolean> {
    const { id } = command;
    const mcp = ctx.host.config.get().mcp;
    const refuse = (decision: AgentCallDecision, reason: string, message: string, extra: Record<string, unknown> = {}): never => {
      trace.decision = decision;
      const hint = command.refusalHint?.(input as never);
      throw new QuiverError('MUTATION_BLOCKED', hint ? `${message} ${hint}` : message, { reason, ...extra });
    };
    if (mcp.paused) refuse('paused', 'paused', 'Agents are paused in Quiver. The user can resume them from the status bar or Settings > MCP.');

    const action = await actionOf(command, input, ctx);
    if (action) trace.action = action;
    // A call of a command with actions whose action could not be told may be any of them, so it counts as changing
    // data: the mode decides it when no rule for the whole command does, never the default for reads.
    const unknownAction = command.actions !== undefined && action === undefined;
    const mutates = unknownAction || (typeof command.mutating === 'function' ? await command.mutating(input as never, ctx) : Boolean(command.mutating));
    const agentName = ctx.agent?.name;
    const decide = (config: typeof mcp, mutating = mutates, withAction = true) =>
      decideAgentPermission({
        commandId: id,
        mutating,
        permissions: config.permissions ?? { mode: config.allowMutating ? 'allow' : 'read-only', rules: [] },
        workspaceRules: workspaceRulesFor(config, ctx.workspace?.id, command.scope),
        action: withAction ? action : undefined,
        agent: agentName,
      });
    const what = action ? `"${id}" (${action})` : `"${id}"`;
    const actionDetails = action ? { action } : {};
    const refuseDenied = (decision: ReturnType<typeof decide>): void => {
      if (decision.action !== 'deny') return;
      if (decision.source === 'mode') {
        refuse('refused', 'read-only', `Command ${what} can change data and agents are read-only. The user can allow it, or have Quiver ask each time, in Settings > MCP.`, actionDetails);
      }
      const forAgent = decision.rule?.agent ? ` for ${decision.rule.agent}` : '';
      refuse('refused', 'rule', `Command ${what} is denied to agents by a ${decision.level} rule (${decision.rule?.match}${forAgent}) in Settings > MCP.`, { rule: decision.rule, level: decision.level, ...actionDetails });
    };
    const decision = decide(mcp);
    if (decision.action === 'allow') {
      trace.decision = 'allowed';
      // Let through as changing data when the permissions would have let it through as such too (allow mode, an allow
      // rule): what the handler finds only as it sends (a redirect, a capture over a secret) is then allowed as well.
      // Never after a prompt: the user approved what the prompt showed, not a later surprise. Probed without the call's
      // action: a rule allowing one read action (`db.query.run#select`) says nothing about changing data.
      return mutates || decide(mcp, true, false).action === 'allow';
    }
    refuseDenied(decision);

    if (!ctx.host.approvals) refuse('refused', 'no-approver', `Command ${what} needs the user's approval, and this Quiver has no window to ask in.`, actionDetails);
    if (command.beforeApproval) {
      try {
        await command.beforeApproval(input as never, ctx);
      } catch (err) {
        trace.decision = 'refused';
        throw err;
      }
    }
    const workspace = ctx.workspace ? { id: ctx.workspace.id, name: ctx.workspace.name, path: ctx.workspace.path } : null;
    const agent = ctx.agent ?? { name: 'unknown', version: null, userAgent: null };
    const about = await aboutCall(command, input, ctx);
    const outcome = await ctx.host.approvals!.request(
      { agent, workspace, commandId: id, title: command.title, input: maskArguments(input), mutating: mutates, ...actionDetails, ...(about ? { about } : {}) },
      ctx.signal,
    );
    if (outcome.approved) {
      // The user may have paused agents or made the permissions stricter while the call waited; that wins.
      const now = ctx.host.config.get().mcp;
      if (now.paused) refuse('paused', 'paused', `Command "${id}" was waiting for the user's approval when agents were paused.`);
      refuseDenied(decide(now));
      // What the user read must still be what runs: it may have been saved or pulled anew while the call waited.
      // Something saved under an id that named nothing when they were asked counts too.
      if (canonicalJson((await aboutCall(command, input, ctx)) ?? null) !== canonicalJson(about ?? null)) {
        refuse('refused', 'changed', `${about?.title ?? 'What the call names'} changed while the call waited for the user's approval, so what they allowed is not what would run. Try again, and the user is asked about it as it is now.`, actionDetails);
      }
      trace.decision = 'approved';
      return mutates;
    }
    if (outcome.reason === 'approval-timeout') refuse('approval-timeout', 'approval-timeout', `Command ${what} waited for the user's approval and got no answer in time.`, actionDetails);
    if (outcome.reason === 'paused') refuse('paused', 'paused', `Command ${what} was waiting for the user's approval when agents were paused.`, actionDetails);
    if (outcome.reason === 'cancelled') refuse('cancelled', 'cancelled', `Command ${what} stopped waiting for the user's approval because the call was cancelled.`, actionDetails);
    return refuse('denied', 'denied', `The user denied ${what}.`, actionDetails);
  }
}

/** What a command says its call acts on, for the approval dialog. A call it cannot describe (nothing saved under that id) is asked about by its arguments alone. */
async function aboutCall(command: CommandDefinition & ApprovalDetails, input: unknown, ctx: CommandContext): Promise<ApprovalSubject | undefined> {
  try {
    return await command.about?.(input as never, ctx);
  } catch {
    return undefined;
  }
}

/**
 * An error as an agent gets it: the credentials of every URL in its message and in the strings of its details masked
 * (a password before `@`, credential query parameters), and `values` scrubbed. Its code (and for a plain Error its
 * name) stays, so the agent still learns what went wrong.
 */
export function scrubAgentError(err: unknown, values: string[] = []): unknown {
  if (err instanceof QuiverError) {
    return new QuiverError(err.code, scrubText(err.message, values), err.details === undefined ? undefined : scrubDeep(err.details, values));
  }
  if (err instanceof Error) {
    const message = scrubText(err.message, values);
    if (message === err.message) return err;
    const scrubbed = new Error(message);
    scrubbed.name = err.name;
    return scrubbed;
  }
  return typeof err === 'string' ? scrubText(err, values) : err;
}

/** Typed helper so module authors get inference on `handler` from `input`. */
export function defineCommand<S extends AnyZodObject, O>(def: CommandDefinition<S, O> & ApprovalDetails<z.infer<S>>): CommandDefinition {
  return def as unknown as CommandDefinition;
}

export function defineModule(mod: ModuleMain): ModuleMain {
  return mod;
}
