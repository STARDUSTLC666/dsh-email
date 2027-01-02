import shapes from './ews-shapes.json' with { type: 'json' }
import { esc } from './ews-xml.js'

export type FolderRef = { id: string } | { distinguished: string }

// Single pass: neither XML markup nor a second template variable supplied
// inside a mailbox, message id or search string can be interpreted as syntax.
function render(shape: string, fields: Record<string, string>) {
  return shape.replace(/\{\{([a-z]+)\}\}/g, (_match, key) => {
    if (!Object.hasOwn(fields, key)) throw new Error('Unknown EWS request field')
    return fields[key]!
  })
}

export function folder(mailbox: string, ref: FolderRef): string {
  if ('id' in ref) return render(shapes.folderById, { id: esc(ref.id) })
  if (!Object.hasOwn(shapes.special, ref.distinguished)) throw new Error('Unknown Exchange folder')
  return render(shapes.special[ref.distinguished as keyof typeof shapes.special], { mailbox: esc(mailbox) })
}

export function getFolders(mailbox: string, folders: FolderRef[]) {
  return render(shapes.folders, { ids: folders.map(ref => folder(mailbox, ref)).join('') })
}

export function findFolders(mailbox: string, offset: number) {
  return render(shapes.tree, { mailbox: esc(mailbox), offset: String(offset) })
}

export function findItems(mailbox: string, ref: FolderRef, limit: number, offset: number, conditions: string[]) {
  // Only the internal EWS search compiler supplies these escaped predicates.
  const filter = conditions.length === 1 ? conditions[0]! : '<t:And>' + conditions.join('') + '</t:And>'
  return render(conditions.length ? shapes.filtered : shapes.list, {
    folder: folder(mailbox, ref), top: String(limit), offset: String(offset), filter,
  })
}

export function getItems(ids: string[], mode: 'message' | 'flags' | 'subject') {
  return render(shapes.items[mode], { ids: ids.map(id => render(shapes.itemById, { id: esc(id) })).join('') })
}
