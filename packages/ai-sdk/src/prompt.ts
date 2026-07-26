/**
 * Finding every piece of text in a V4 prompt, and writing it back.
 *
 * The prompt is a discriminated union several levels deep, and user-authored
 * text hides in more places than the obvious one. Missing a slot means shipping
 * personal data to the model, so this enumerates them exhaustively rather than
 * handling the common case:
 *
 *   system   — content is a bare string, not parts
 *   user     — text parts, and file parts whose data is inline text
 *   assistant— text, reasoning, and the arguments of historical tool calls
 *   tool     — tool results, whose output is itself a union of five shapes,
 *              two of which nest arbitrary JSON
 *
 * Tool results matter as much as user messages: in an agent loop a CRM lookup
 * returns raw customer records straight into context.
 */

/** One readable/writable piece of text somewhere in the prompt. */
export interface TextSlot {
  read(): string;
  write(value: string): void;
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Every string leaf inside an arbitrary JSON value. */
function jsonSlots(container: { value: unknown }): TextSlot[] {
  const slots: TextSlot[] = [];
  const walk = (node: unknown, set: (v: unknown) => void): void => {
    if (typeof node === "string") {
      slots.push({ read: () => node, write: (v) => set(v) });
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, (v) => ((node as Json[])[i] = v as Json)));
      return;
    }
    if (node && typeof node === "object") {
      for (const key of Object.keys(node)) {
        walk((node as Record<string, unknown>)[key], (v) => {
          (node as Record<string, unknown>)[key] = v;
        });
      }
    }
  };
  walk(container.value, (v) => (container.value = v));
  return slots;
}

function filePartSlots(part: { data?: unknown }): TextSlot[] {
  // SharedV4FileDataText — an inline text document, as user-authored as a message.
  const data = part.data as { type?: string; text?: string } | undefined;
  if (data && data.type === "text" && typeof data.text === "string") {
    return [{ read: () => data.text as string, write: (v) => (data.text = v) }];
  }
  return [];
}

function toolResultSlots(part: { output?: unknown }): TextSlot[] {
  const output = part.output as { type?: string; value?: unknown } | undefined;
  if (!output) return [];
  switch (output.type) {
    case "text":
    case "error-text":
      return typeof output.value === "string"
        ? [{ read: () => output.value as string, write: (v) => (output.value = v) }]
        : [];
    case "json":
    case "error-json":
      return jsonSlots(output as { value: unknown });
    case "content": {
      const parts = (output.value ?? []) as { type?: string; text?: string; data?: unknown }[];
      return parts.flatMap((p) =>
        p.type === "text" && typeof p.text === "string"
          ? [{ read: () => p.text as string, write: (v: string) => (p.text = v) }]
          : p.type === "file"
            ? filePartSlots(p)
            : [],
      );
    }
    default:
      // execution-denied carries only a reason; nothing user-authored.
      return [];
  }
}

/**
 * Every text slot in a prompt, in document order.
 *
 * Order matters: token numbering follows first appearance, so a stable
 * traversal is what makes `<PERSON_1>` mean the same thing run to run.
 */
export function promptTextSlots(prompt: unknown): TextSlot[] {
  const messages = (prompt ?? []) as {
    role?: string;
    content?: unknown;
  }[];
  const slots: TextSlot[] = [];

  for (const message of messages) {
    if (message.role === "system") {
      if (typeof message.content === "string") {
        const m = message as { content: string };
        slots.push({ read: () => m.content, write: (v) => (m.content = v) });
      }
      continue;
    }

    const parts = (message.content ?? []) as {
      type?: string;
      text?: string;
      input?: unknown;
      data?: unknown;
      output?: unknown;
    }[];
    if (!Array.isArray(parts)) continue;

    for (const part of parts) {
      switch (part.type) {
        case "text":
        case "reasoning":
          if (typeof part.text === "string") {
            slots.push({ read: () => part.text as string, write: (v) => (part.text = v) });
          }
          break;
        case "file":
        case "reasoning-file":
          slots.push(...filePartSlots(part));
          break;
        case "tool-call":
          // Prompt-side tool calls carry a *parsed* object in `input` — unlike
          // the result side, where the same field name holds a JSON string.
          slots.push(...jsonSlots({ get value() { return part.input; }, set value(v) { part.input = v; } }));
          break;
        case "tool-result":
          slots.push(...toolResultSlots(part));
          break;
        default:
          break;
      }
    }
  }
  return slots;
}
