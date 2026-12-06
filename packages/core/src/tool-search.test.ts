import { describe, expect, it } from 'vitest'
import { Type } from 'typebox'
import { Bm25Ranker, createToolSearchDocument, tokenize } from './tool-search.js'
import type { ToolNamespace } from './tool-search.js'

function doc(name: string, description: string, namespace?: ToolNamespace) {
  return createToolSearchDocument({ name, description, parameters: Type.Object({}) }, namespace)
}

describe('tool search', () => {
  const ranker = new Bm25Ranker()

  it('a name match beats any number of description mentions', () => {
    const docs = [
      doc('notes', 'calendar calendar calendar calendar calendar calendar entries and more calendar'),
      doc('calendar', 'Manage events'),
    ]
    expect(ranker.rank('calendar', docs, 8)[0]?.name).toBe('calendar')
  })

  it('ranks an exact tool name first', () => {
    const docs = [
      doc('file_read_many', 'Read many files at once from disk'),
      doc('read_text', 'Read file contents from disk'),
      doc('file_read', 'Opens something'),
    ]
    expect(ranker.rank('file_read', docs, 8)[0]?.name).toBe('file_read')
    expect(ranker.rank('thread_read', [doc('mcp__app__thread_read', 'x'), doc('thread_list', 'read thread')], 8)[0]?.name)
      .toBe('mcp__app__thread_read')
  })

  it('matches plural forms', () => {
    expect(tokenize('issues searches files')).toEqual(['issue', 'search', 'file'])
    const result = ranker.rank('issues', [doc('other', 'unrelated'), doc('create_issue', 'Create an issue')], 8)
    expect(result.map(m => m.name)).toEqual(['create_issue'])
  })

  it('indexes parameter names and descriptions', () => {
    const d = createToolSearchDocument({
      name: 'x',
      description: 'thing',
      parameters: Type.Object({ repository: Type.String({ description: 'Owner slash name' }) }),
    })
    expect(ranker.rank('repository owner', [d, doc('y', 'other')], 8)[0]?.name).toBe('x')
  })

  it('uses the namespace text and respects the limit', () => {
    const ns = { name: 'github', description: 'GitHub issues and pull requests' }
    const docs = [doc('mcp__github__list', 'List things', ns), doc('list_files', 'List things')]
    expect(ranker.rank('github list', docs, 8)[0]?.name).toBe('mcp__github__list')
    expect(ranker.rank('list', docs, 1)).toHaveLength(1)
    expect(ranker.rank('the', docs, 8)).toEqual([])
  })
})
