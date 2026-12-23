export const WEB_SEARCH_TOOL_ID = 'web_search'
export const WEB_FETCH_TOOL_ID = 'web_fetch'
export const SEARCH_OUTLINE_TOOL_ID = 'search_outline'

export interface ToolOption {
  id: string
  name: string
  description: string
}

export interface CustomHttpToolConfig {
  id: string
  name: string
  description: string
  urlTemplate: string
}

export interface CustomHttpToolDraft {
  name: string
  description: string
  urlTemplate: string
}

export const APPROVED_TOOL_ORIGINS = [
  {
    origin: 'https://api.github.com',
    label: 'GitHub public API',
    examplePath: '/repos/{{owner}}/{{repo}}/issues',
  },
  {
    origin: 'https://api.open-meteo.com',
    label: 'Open-Meteo',
    examplePath: '/v1/forecast?latitude={{latitude}}&longitude={{longitude}}&current=temperature_2m',
  },
] as const

export const BUILTIN_TOOL_OPTIONS: ToolOption[] = [
  {
    id: WEB_SEARCH_TOOL_ID,
    name: 'Web search',
    description: 'Search DuckDuckGo for current information and sources.',
  },
  {
    id: WEB_FETCH_TOOL_ID,
    name: 'Read webpages',
    description: 'Extract readable Markdown from a public webpage through Jina Reader.',
  },
  {
    id: SEARCH_OUTLINE_TOOL_ID,
    name: 'Search existing notes',
    description: 'Search outline nodes the user already has to check for existing content on a topic.',
  },
]

function templateParameters(template: string): string[] {
  return [...template.matchAll(/\{\{([a-zA-Z][a-zA-Z0-9_]*)\}\}/g)]
    .map((match) => match[1])
    .filter((name, index, all) => all.indexOf(name) === index)
}

function approvedTemplateUrl(template: string): URL {
  const substituted = template.replace(/\{\{[a-zA-Z][a-zA-Z0-9_]*\}\}/g, 'example')
  const url = new URL(substituted)
  if (!APPROVED_TOOL_ORIGINS.some((item) => item.origin === url.origin)) {
    throw new Error('Choose an approved API origin.')
  }
  if (url.protocol !== 'https:') throw new Error('Custom tools must use HTTPS.')
  if (url.username || url.password) throw new Error('Custom tool URLs cannot contain credentials.')
  return url
}

export function validateCustomToolDraft(draft: CustomHttpToolDraft): CustomHttpToolDraft {
  const name = draft.name.trim().toLowerCase()
  const description = draft.description.trim()
  const urlTemplate = draft.urlTemplate.trim()
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(name)) {
    throw new Error('Tool names must use 2–64 lowercase letters, numbers, or underscores.')
  }
  if ([WEB_SEARCH_TOOL_ID, WEB_FETCH_TOOL_ID, SEARCH_OUTLINE_TOOL_ID].includes(name)) throw new Error('That tool name is reserved.')
  if (!description || description.length > 500) throw new Error('Add a description of up to 500 characters.')
  approvedTemplateUrl(urlTemplate)
  if (!templateParameters(urlTemplate).length) throw new Error('Add at least one {{parameter}} to the URL.')
  return { name, description, urlTemplate }
}
