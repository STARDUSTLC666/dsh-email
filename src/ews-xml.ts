import { parseDocument } from 'htmlparser2'

/**
 * Just enough XML for EWS SOAP: a parsed tree addressed by local names, and
 * escaping for the requests. htmlparser2 in XML mode decodes the five XML
 * entities and numeric references, and never resolves a DTD or an external
 * entity.
 */
export interface XmlElement {
  type: string
  name: string
  attribs: Record<string, string>
  children: XmlNode[]
}
type XmlNode = { type: string; name?: string; attribs?: Record<string, string>; children?: XmlNode[]; data?: string }

export const SOAP_NS = 'http://schemas.xmlsoap.org/soap/envelope/'
export const TYPES_NS = 'http://schemas.microsoft.com/exchange/services/2006/types'
export const MESSAGES_NS = 'http://schemas.microsoft.com/exchange/services/2006/messages'

export function localName(name: string): string {
  const colon = name.indexOf(':')
  return colon < 0 ? name : name.slice(colon + 1)
}

const isElement = (node: XmlNode): node is XmlElement => (node.type === 'tag' || node.type === 'script' || node.type === 'style') && typeof node.name === 'string'

export function parseXml(xml: string): XmlElement {
  const document = parseDocument(xml, { xmlMode: true }) as unknown as XmlNode
  const root = (document.children ?? []).find(isElement)
  if (!root) throw new Error('Exchange 返回了无效 XML / Exchange returned invalid XML')
  return root
}

/** Element children, optionally only those with one local name. */
export function children(node: XmlElement | undefined, name?: string): XmlElement[] {
  if (!node) return []
  return node.children.filter(isElement).filter(child => name === undefined || localName(child.name) === name)
}

export function child(node: XmlElement | undefined, name: string): XmlElement | undefined {
  return node?.children.find((item): item is XmlElement => isElement(item) && localName(item.name) === name)
}

/** Follow a chain of local names. */
export function path(node: XmlElement | undefined, ...names: string[]): XmlElement | undefined {
  let current = node
  for (const name of names) current = child(current, name)
  return current
}

export function text(node: XmlElement | undefined): string {
  if (!node) return ''
  const parts: string[] = []
  const walk = (item: XmlNode): void => {
    if (item.type === 'text' || item.type === 'cdata') {
      if (typeof item.data === 'string') parts.push(item.data)
      for (const nested of item.children ?? []) walk(nested)
      return
    }
    for (const nested of item.children ?? []) walk(nested)
  }
  walk(node)
  return parts.join('')
}

export function attr(node: XmlElement | undefined, name: string): string | undefined {
  return node?.attribs[name]
}

/** Characters XML 1.0 can carry: tab, newlines, and everything from space up except surrogates and U+FFFE/U+FFFF. */
const xmlChar = (code: number): boolean => code === 0x9 || code === 0xa || code === 0xd
  || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff)

/** Escape text or an attribute value, dropping characters XML 1.0 cannot carry. */
export function esc(value: string): string {
  let out = ''
  for (const character of value) {
    const code = character.codePointAt(0)!
    if (!xmlChar(code)) continue
    out += character === '&' ? '&amp;' : character === '<' ? '&lt;' : character === '>' ? '&gt;'
      : character === '"' ? '&quot;' : character === "'" ? '&apos;' : character
  }
  return out
}

/** Exchange 2013 SP1 is the oldest schema with every field this client uses (item:Flag, SuppressReadReceipts). */
export const REQUEST_SERVER_VERSION = 'Exchange2013_SP1'

export function soapEnvelope(body: string): string {
  return '<?xml version="1.0" encoding="utf-8"?>'
    + '<soap:Envelope xmlns:soap="' + SOAP_NS + '" xmlns:t="' + TYPES_NS + '" xmlns:m="' + MESSAGES_NS + '">'
    + '<soap:Header><t:RequestServerVersion Version="' + REQUEST_SERVER_VERSION + '"/></soap:Header>'
    + '<soap:Body>' + body + '</soap:Body></soap:Envelope>'
}

export class EwsResponseError extends Error {
  /** How long Exchange asked clients to wait (ErrorServerBusy), when it said. */
  readonly backOffMs?: number
  constructor(message: string, readonly code: string, backOffMs?: number) {
    super(message)
    if (backOffMs !== undefined) this.backOffMs = backOffMs
  }
}

const squash = (value: string): string => value.replace(/\s+/g, ' ').trim()

/**
 * The machine-readable part of an error: `<t:Value Name="BackOffMilliseconds">`
 * pairs, or schema-validation details such as LineNumber and Violation.
 */
function messageXml(node: XmlElement | undefined, known = ''): { text: string; backOffMs?: number } {
  const parts: string[] = []
  let backOffMs: number | undefined
  for (const item of children(child(node, 'MessageXml'))) {
    const name = localName(item.name) === 'Value' ? attr(item, 'Name') ?? 'Value' : localName(item.name)
    const value = squash(text(item))
    if (name === 'BackOffMilliseconds' && /^\d+$/.test(value)) backOffMs = Number(value)
    // A schema fault repeats its Violation in faultstring; keep only what is new.
    if (value && !(value.length > 20 && known.includes(value.slice(0, 60)))) parts.push(name + ': ' + value)
  }
  return { text: parts.join('; ').slice(0, 500), ...(backOffMs !== undefined ? { backOffMs } : {}) }
}

/** The SOAP fault of a 500 response, when the body is one. */
export function soapFault(root: XmlElement): { code: string; message: string; backOffMs?: number } | undefined {
  const fault = path(root, 'Body', 'Fault')
  if (!fault) return undefined
  const detail = child(fault, 'detail')
  const code = squash(text(child(detail, 'ResponseCode')) || text(child(fault, 'faultcode')).replace(/^.*:/, ''))
  // detail/Message is often generic ("The request failed schema validation."); faultstring and MessageXml say what failed.
  const summary = squash(text(child(detail, 'Message')))
  const specific = squash(text(child(fault, 'faultstring')))
  const extra = messageXml(detail, specific)
  const message = [specific || summary, extra.text].filter(Boolean).join(' — ')
  return { code, message, ...(extra.backOffMs !== undefined ? { backOffMs: extra.backOffMs } : {}) }
}

/** Milliseconds Exchange asked to wait, when any part of this response says the server is busy. */
export function serverBusy(root: XmlElement): number | undefined {
  const fault = soapFault(root)
  if (fault) return fault.code === 'ErrorServerBusy' ? fault.backOffMs ?? 0 : undefined
  const body = child(root, 'Body')
  for (const response of children(body)) {
    for (const message of children(child(response, 'ResponseMessages'))) {
      if (text(child(message, 'ResponseCode')).trim() === 'ErrorServerBusy') return messageXml(message).backOffMs ?? 0
    }
  }
  return undefined
}

/**
 * The response messages of one operation (`FindItem` → every
 * `FindItemResponseMessage`), in request order.
 */
export function responseMessages(root: XmlElement, operation: string): XmlElement[] {
  const response = path(root, 'Body', operation + 'Response', 'ResponseMessages')
  if (!response) {
    const fault = soapFault(root)
    if (fault) throw new EwsResponseError(fault.message || fault.code, fault.code, fault.backOffMs)
    throw new EwsResponseError('Exchange 未返回 ' + operation + ' 结果 / Exchange returned no ' + operation + ' response', 'ErrorInvalidResponse')
  }
  return children(response)
}

export function responseError(message: XmlElement): EwsResponseError | undefined {
  const outcome = attr(message, 'ResponseClass')
  if (outcome === 'Success' || outcome === 'Warning') return undefined
  const code = text(child(message, 'ResponseCode')).trim() || 'ErrorUnknown'
  const extra = messageXml(message)
  const summary = [squash(text(child(message, 'MessageText'))), extra.text].filter(Boolean).join(' — ')
  return new EwsResponseError(summary || code, code, extra.backOffMs)
}

/** The single response message of an operation, or its error. */
export function singleResponse(root: XmlElement, operation: string): XmlElement {
  const [message] = responseMessages(root, operation)
  if (!message) throw new EwsResponseError('Exchange 未返回 ' + operation + ' 结果 / Exchange returned no ' + operation + ' response', 'ErrorInvalidResponse')
  const error = responseError(message)
  if (error) throw error
  return message
}
