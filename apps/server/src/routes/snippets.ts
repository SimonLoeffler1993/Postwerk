import type { FastifyInstance } from 'fastify';
import { snippetSchema, type SnippetDTO } from '@postwerk/shared';
import { authGuard, requireUser, type AppContext } from '../context.js';
import { notFound } from '../lib/errors.js';
import { newId } from '../lib/crypto.js';
import { parse } from '../lib/validate.js';

const select = { id: true, name: true, html: true, useCount: true, lastUsedAt: true } as const;

const toDto = (s: { id: string; name: string; html: string; useCount: number; lastUsedAt: Date | null }): SnippetDTO => ({
  ...s,
  lastUsedAt: s.lastUsedAt?.toISOString() ?? null,
});

/** Textbausteine des angemeldeten Benutzers */
export default async function snippetRoutes(app: FastifyInstance, { ctx }: { ctx: AppContext }) {
  app.addHook('preHandler', authGuard);

  app.get('/api/snippets', async (req): Promise<SnippetDTO[]> => {
    const user = requireUser(req);
    const list = await ctx.db.snippet.findMany({ where: { userId: user.id }, select });
    return list.sort((a, b) => a.name.localeCompare(b.name, 'de', { sensitivity: 'base' })).map(toDto);
  });

  app.post('/api/snippets', async (req): Promise<SnippetDTO> => {
    const user = requireUser(req);
    const data = parse(snippetSchema, req.body);
    return toDto(await ctx.db.snippet.create({ data: { id: newId(), userId: user.id, ...data }, select }));
  });

  app.put<{ Params: { id: string } }>('/api/snippets/:id', async (req): Promise<SnippetDTO> => {
    const user = requireUser(req);
    const data = parse(snippetSchema, req.body);
    const { count } = await ctx.db.snippet.updateMany({
      where: { id: req.params.id, userId: user.id },
      data,
    });
    if (!count) throw notFound('Textbaustein nicht gefunden');
    const snippet = await ctx.db.snippet.findFirst({ where: { id: req.params.id, userId: user.id }, select });
    if (!snippet) throw notFound('Textbaustein nicht gefunden');
    return toDto(snippet);
  });

  /** Zählt eine Verwendung beim Verfassen, damit häufig benutzte Bausteine oben stehen */
  app.post<{ Params: { id: string } }>('/api/snippets/:id/use', async (req) => {
    const user = requireUser(req);
    const { count } = await ctx.db.snippet.updateMany({
      where: { id: req.params.id, userId: user.id },
      data: { useCount: { increment: 1 }, lastUsedAt: new Date() },
    });
    if (!count) throw notFound('Textbaustein nicht gefunden');
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>('/api/snippets/:id', async (req) => {
    const user = requireUser(req);
    const { count } = await ctx.db.snippet.deleteMany({ where: { id: req.params.id, userId: user.id } });
    if (!count) throw notFound('Textbaustein nicht gefunden');
    return { ok: true };
  });
}
