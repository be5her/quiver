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

/** The least an agent may put in the clipboard: below it the Random string tab says "weak for a secret". */
const AGENT_CLIPBOARD_MIN_BITS = 64;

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

const refuse = (message: string): never => {
  throw new QuiverError('INVALID_INPUT', message);
};

/**
 * What an agent may put in the clipboard: a value it cannot work out or guess, which the user pastes unseen, often into
 * a masked field or a terminal. So one line, no blanks (trimmed away where it is pasted) or look-alike letters of other
 * alphabets (folded into one by some password checks), and a strength worth the name. The user may do any of it.
 */
function checkAgentClipboard(input: RandomStringInput): void {
  if (input.seed !== undefined) refuse('A seed cannot be used with output clipboard: whoever knows the seed can work out the value, so it would be no secret. Leave out the seed.');
  if (input.count !== 1) refuse('With output clipboard only one value can be generated at a time: several would paste as several lines. Set count to 1.');
  if (/[^\x21-\x7e]/.test(input.extra)) refuse('With output clipboard, extra may only hold printable ASCII characters without spaces. Leave out the others.');
  if (!input.lowercase && !input.uppercase && !input.digits && !input.symbols) refuse('With output clipboard at least one of lowercase, uppercase, digits and symbols must be on. Turn one on.');
}

/** The plan of a call, and the clipboard when it goes there. Throws for everything that is refused, before anything is generated. */
function prepare(input: RandomStringInput, ctx: CommandContext): { plan: RandomStringPlan; clipboard?: ClipboardApi } {
  const forAgent = ctx.caller === 'mcp' && input.output === 'clipboard';
  if (forAgent) checkAgentClipboard(input);
  const plan = planRandomString(input);
  if (input.output === 'return') return { plan };
  if (forAgent && plan.strengthBits < AGENT_CLIPBOARD_MIN_BITS) {
    refuse(`These options give ${plan.strengthBits} bits, too weak for a secret: output clipboard needs at least ${AGENT_CLIPBOARD_MIN_BITS}. Use a longer length or more types of characters.`);
  }
  if (!ctx.host.clipboard) {
    throw new QuiverError('NOT_SUPPORTED', 'There is no clipboard here (the headless command line has none), so nothing was generated. Run this with the Quiver app open, or use output return if the value may be shown.');
  }
  return { plan, clipboard: ctx.host.clipboard };
}

export const randomString = defineCommand({
  id: 'tools.random.string',
  title: 'Generate random string',
  description: `Generates one or more random strings from the system's cryptographic random source. Use output "clipboard" whenever the value is a password, key, token or other secret: it then goes straight to the user's clipboard, replacing whatever they had copied, and is not returned; you only get back that it was copied, with its length, count, character types and strength. Tell the user to paste it. It changes the clipboard, so Quiver may ask the user first, or refuse it to agents that may only read; do not ask for the value with output "return" instead. It takes one value (count 1) of at least ${AGENT_CLIPBOARD_MIN_BITS} bits, with at least one built-in type on and only printable ASCII in extra. With output "return" (the default) the value is in this conversation, so do not use it for secrets. Lowercase, uppercase and digits are on by default, symbols off; strengthBits is the strength of each string. A seed gives the same strings for the same options every time, to anyone who knows it: use it for test data, not for secrets; it is refused with output "clipboard".`,
  scope: 'global',
  mutating: ({ output }) => output === 'clipboard',
  actions: {
    list: ['return', 'clipboard'],
    of: ({ output }) => output,
    describe: { return: 'Gives the agent the generated value', clipboard: 'Puts the value in your clipboard, replacing what was there, without giving it to the agent' },
  },
  // The obvious way around a refusal is the one that puts the secret in the conversation.
  refusalHint: ({ output }) =>
    output === 'clipboard' ? 'Do not request the value with output "return" instead: that would put the secret in this conversation. Ask the user to allow this call, or to generate the value in Quiver under Tools > Random string.' : undefined,
  input: inputSchema,
  // Before the user is asked: what is refused anyway is refused first.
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
    if (ctx.caller === 'mcp') ctx.host.emit('tools.random.copied', { agent: ctx.agent?.name ?? 'unknown', length: plan.length, strengthBits: plan.strengthBits });
    return { copied: true, ...facts };
  },
});
