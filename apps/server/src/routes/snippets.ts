import type { FastifyInstance } from 'fastify';
import { snippetSchema, type SnippetDTO } from '@postwerk/shared';
import { authGuard, requireUser, type AppContext } from '../context.js';
import { notFound } from '../lib/errors.js';
import { newId } from '../lib/crypto.js';
import { parse } from '../lib/validate.js';

const select = { id: true, name: true, html: true } as const;

/** Textbausteine des angemeldeten Benutzers */
export default async function snippetRoutes(app: FastifyInstance, { ctx }: { ctx: AppContext }) {
  app.addHook('preHandler', authGuard);

  app.get('/api/snippets', async (req): Promise<SnippetDTO[]> => {
    const user = requireUser(req);
    const list = await ctx.db.snippet.findMany({ where: { userId: user.id }, select });
    return list.sort((a, b) => a.name.localeCompare(b.name, 'de', { sensitivity: 'base' }));
  });

  app.post('/api/snippets', async (req): Promise<SnippetDTO> => {
    const user = requireUser(req);
    const data = parse(snippetSchema, req.body);
    return ctx.db.snippet.create({ data: { id: newId(), userId: user.id, ...data }, select });
  });

  app.put<{ Params: { id: string } }>('/api/snippets/:id', async (req): Promise<SnippetDTO> => {
    const user = requireUser(req);
    const data = parse(snippetSchema, req.body);
    const { count } = await ctx.db.snippet.updateMany({
      where: { id: req.params.id, userId: user.id },
      data,
    });
    if (!count) throw notFound('Textbaustein nicht gefunden');
    return { id: req.params.id, ...data };
  });

  app.delete<{ Params: { id: string } }>('/api/snippets/:id', async (req) => {
    const user = requireUser(req);
    const { count } = await ctx.db.snippet.deleteMany({ where: { id: req.params.id, userId: user.id } });
    if (!count) throw notFound('Textbaustein nicht gefunden');
    return { ok: true };
  });
}
