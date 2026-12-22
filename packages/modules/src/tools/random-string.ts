import {
  DEFAULT_RANDOM_STRING,
  LOOK_ALIKES,
  QuiverError,
  RANDOM_STRING_MAX_COUNT,
  RANDOM_STRING_MAX_LENGTH,
  RANDOM_STRING_MAX_SEED,
  RANDOM_STRING_SETS,
  defineCommand,
  planRandomString,
  type ClipboardApi,
  type CommandContext,
  type RandomStringPlan,
} from '@quiver/core';
import { generateRandomStrings } from '@quiver/core/node';
import { z } from 'zod';

const defaults = DEFAULT_RANDOM_STRING;

const inputSchema = z.object({
  length: z.number().int().min(1).max(RANDOM_STRING_MAX_LENGTH).default(defaults.length).describe('Characters in each string'),
  count: z.number().int().min(1).max(RANDOM_STRING_MAX_COUNT).default(defaults.count).describe('How many strings; several are joined with line breaks'),
  lowercase: z.boolean().default(defaults.lowercase),
  uppercase: z.boolean().default(defaults.uppercase),
  digits: z.boolean().default(defaults.digits),
  symbols: z.boolean().default(defaults.symbols).describe(`${RANDOM_STRING_SETS.symbols} (no quotes, backslash or backtick)`),
  extra: z.string().max(400).default(defaults.extra).describe('Characters of your own to pick from as well'),
  excludeLookAlikes: z.boolean().default(defaults.excludeLookAlikes).describe(`Leaves out ${[...LOOK_ALIKES].join(' ')}`),
  requireEach: z.boolean().default(defaults.requireEach).describe('Every string holds at least one character of each selected type, in no fixed position'),
  seed: z.string().min(1).max(RANDOM_STRING_MAX_SEED).optional().describe('Makes the result reproducible by anyone who knows the seed: for test data, never for secrets'),
  output: z.enum(['return', 'clipboard']).default('return').describe('clipboard: put the value in the user’s clipboard and do not return it. Use it for every password, key or other secret'),
});

type RandomStringInput = z.infer<typeof inputSchema>;

/** The plan of a call, and the clipboard when it goes there. Throws for everything that is refused, before anything is generated. */
function prepare(input: RandomStringInput, ctx: CommandContext): { plan: RandomStringPlan; clipboard?: ClipboardApi } {
  const plan = planRandomString(input);
  if (input.output === 'return') return { plan };
  if (ctx.caller === 'mcp') {
    // The point of the clipboard is that the agent does not know the value, so it must not be able to work it out.
    if (input.seed !== undefined) throw new QuiverError('INVALID_INPUT', 'A seed cannot be used with output clipboard: whoever knows the seed can work out the value, so it would be no secret. Leave out the seed.');
    if (plan.strengthBits === 0) throw new QuiverError('INVALID_INPUT', 'These options leave only one possible value, so it would be no secret. Use a longer length or more types of characters.');
  }
  if (!ctx.host.clipboard) {
    throw new QuiverError('NOT_SUPPORTED', 'There is no clipboard here (the headless command line has none), so nothing was generated. Run this with the Quiver app open, or use output return if the value may be shown.');
  }
  return { plan, clipboard: ctx.host.clipboard };
}

export const randomString = defineCommand({
  id: 'tools.random.string',
  title: 'Generate random string',
  description: `Generates one or more random strings from the system's cryptographic random source. Use output "clipboard" whenever the value is a password, key, token or other secret: it then goes straight to the user's clipboard, replacing whatever they had copied, and is not returned; you only get back that it was copied, with its length, count, character types and strength. Tell the user to paste it. With output "return" (the default) the value is in this conversation, so do not use it for secrets. Lowercase, uppercase and digits are on by default, symbols off; strengthBits is the strength of each string. A seed gives the same strings for the same options every time, to anyone who knows it: use it for test data, not for secrets; it is refused with output "clipboard".`,
  scope: 'global',
  input: inputSchema,
  // With an ask rule: what is refused anyway is refused before the user is asked.
  beforeApproval: async (input, ctx) => {
    prepare(input, ctx);
  },
  handler: async (input, ctx) => {
    const { plan, clipboard } = prepare(input, ctx);
    const seeded = input.seed !== undefined;
    // Facts that follow from the options alone. Nothing here may depend on the value.
    const facts = {
      length: plan.length,
      count: plan.count,
      characterTypes: plan.types.map((t) => t.type),
      alphabetSize: plan.alphabet.length,
      seeded,
      strengthBits: seeded ? null : plan.strengthBits,
    };
    const values = generateRandomStrings(plan, input.seed);
    const text = values.join('\n');
    if (!clipboard) return { text, values, ...facts };
    try {
      await clipboard.writeText(text);
    } catch {
      // Without the cause: what the system says about a failed write could quote what was written.
      throw new QuiverError('INTERNAL', 'The value could not be put in the clipboard; another program may be holding it. Nothing was returned: try again.');
    }
    if (ctx.caller === 'mcp') ctx.host.emit('tools.random.copied', { agent: ctx.agent?.name ?? 'unknown', count: plan.count });
    return { copied: true, ...facts };
  },
});
