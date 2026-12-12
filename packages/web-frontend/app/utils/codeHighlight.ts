import { createHighlighterCore, type HighlighterCore } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'

const LANG = 'javascript'
const THEMES = { dark: 'github-dark', light: 'github-light' } as const

let highlighterPromise: Promise<HighlighterCore> | null = null

function getHighlighter() {
  highlighterPromise ??= createHighlighterCore({
    themes: [import('shiki/themes/github-dark.mjs'), import('shiki/themes/github-light.mjs')],
    langs: [import('shiki/langs/javascript.mjs')],
    engine: createJavaScriptRegexEngine(),
  })
  return highlighterPromise
}

/**
 * Highlight a script for the codemode card. The single shared highlighter is
 * created lazily on first use, so the shiki engine + grammar only load once
 * the user actually expands a card.
 */
export async function highlightJavaScript(code: string, isDark: boolean): Promise<string> {
  const highlighter = await getHighlighter()
  return highlighter.codeToHtml(code, {
    lang: LANG,
    theme: isDark ? THEMES.dark : THEMES.light,
  })
}
