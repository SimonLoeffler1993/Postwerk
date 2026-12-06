import type { z } from 'zod';
import { badRequest } from './errors.js';

/** Validiert Eingaben und wirft bei Fehlern einen 400 mit lesbarer Meldung */
export function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input ?? {});
  if (!r.success) {
    const msg = r.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join('.') || 'Eingabe'}: ${i.message}`)
      .join('; ');
    throw badRequest(`Ungültige Eingabe – ${msg}`);
  }
  return r.data;
}
