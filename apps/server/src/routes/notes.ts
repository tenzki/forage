import type { FastifyPluginAsync } from 'fastify'
import { notesCreateRequestSchema } from '@forage/protocol'
import type { NotesStore } from '../repository.js'
import { access, boundPrincipal } from './auth.js'
import { idempotencyKey } from './support.js'

export const notesRoutes: FastifyPluginAsync<{ notes: NotesStore }> = async (app, { notes }) => {
  app.post('/api/v1/notes', { config: access('ready', 'notes:create') }, async (request, reply) => {
    const key = idempotencyKey(request.headers['idempotency-key'])
    const input = notesCreateRequestSchema.parse(request.body)
    const result = await notes.createNote(boundPrincipal(request), key, input)
    reply.header('location', `/api/v1/notes/${result.response.noteId}`)
    return reply.code(result.replayed ? 200 : 201).send(result.response)
  })
}
